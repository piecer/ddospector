"""CAS snapshots: selection is mutable, criteria and result prefixes are not."""

from starlette.concurrency import run_in_threadpool

from aiddos.api.errors import DraftError
from aiddos.api.scenarios import canonical
from aiddos.evidence.repository import check_storage
from aiddos.runs.contracts import identifier, require
from aiddos.runs.repository import begin, commit

from . import schema
from .models import parse, sha

SELECT = "SELECT id::text,revision,payload,checksum FROM ddospector_projects_v1.projects"


def check_links(scenarios, project):
    links = [item for item in project.scenarios if item.server]
    if not links:
        return
    registry = scenarios.version_index()
    for item in links:
        link = item.server
        version = registry.get((link.id, link.version))
        require(version and version["digest"] == link.digest, "PROJECT_CONFLICT")
        rules = version["definition"]["success_criteria"]
        require((item.range.minimum, item.range.maximum) ==
                (rules["minimum_delivery_pct"], rules["maximum_delivery_pct"]), "PROJECT_CONFLICT")


def checksum(key, revision, payload):
    return sha(f"{key}:{revision}:".encode() + payload)


def decode(row):
    key, revision, payload, digest = row
    try:
        identifier(key)
        require(revision > 0 and checksum(key, revision, payload) == digest)
        value = parse(payload)
        require(value.revision == revision and canonical(value.model_dump(exclude_unset=True))
                == payload)
        return {"id": key, **value.model_dump(exclude_unset=True)}
    except DraftError:
        raise DraftError("PROJECT_NOT_READY") from None


def listing(rows):
    require(len(rows) <= 32, "PROJECT_NOT_READY")
    items = []
    for row in rows:
        item = decode(row)
        project = item.pop("project")
        items.append({**item, "name": project["name"], "records": len(project["records"]),
                      "scenarios": len(project["scenarios"])})
    return {"items": items}


async def save(op, key, previous, value):
    current = previous["revision"] if previous else 0
    project = value.project.model_dump(exclude_unset=True)
    if previous and previous["project"] == project and value.revision in (current, current - 1):
        return previous
    require(current == value.revision, "PROJECT_CONFLICT")
    require(current < 2147483647, "PROJECT_FULL")
    if previous:
        old = previous["project"]
        require(old["name"] == project["name"], "PROJECT_CONFLICT")
        for field in ("scenarios", "records"):
            require(project[field][:len(old[field])] == old[field], "PROJECT_CONFLICT")
    else:
        count = await op.execute("SELECT count(*) FROM ddospector_projects_v1.projects")
        require(count[0][0] < 32, "PROJECT_FULL")
    revision = current + 1
    payload = canonical({"revision": revision, "project": project})
    require(len(payload) <= 262144)
    params = (revision, payload, checksum(key, revision, payload), key)
    if previous:
        await op.execute("UPDATE ddospector_projects_v1.projects SET revision=%s, payload=%s, "
                         "checksum=%s WHERE id=%s AND revision=%s", (*params, current))
    else:
        await op.execute("INSERT INTO ddospector_projects_v1.projects "
                         "(revision,payload,checksum,id) VALUES(%s,%s,%s,%s)", params)
    rows = await op.execute(SELECT + " WHERE id=%s", (key,))
    result = {"id": key, "revision": revision, "project": project}
    require(len(rows) == 1 and decode(rows[0]) == result, "PROJECT_NOT_READY")
    return result


async def perform(op, socket, scenarios, key, value):
    await check_storage(op, socket)
    await schema.ready(op.execute)
    if value:
        await run_in_threadpool(check_links, scenarios, value.project)
    await begin(op, read=value is None)
    if value:
        # Serializes both first insertion and quota across API processes.
        await op.execute("SELECT pg_advisory_xact_lock(19302305)")
    if key is None:
        rows = await op.execute(SELECT + " ORDER BY id LIMIT 33")
        result = await run_in_threadpool(listing, rows)
    else:
        rows = await op.execute(SELECT + " WHERE id=%s", (key,))
        previous = decode(rows[0]) if rows else None
        if value:
            result = await save(op, key, previous, value)
        else:
            require(previous, "PROJECT_NOT_FOUND")
            result = previous
    await commit(op, mutation=value is not None)
    return result
