CREATE SCHEMA ddospector_projects_v1 AUTHORIZATION aiddos_s02_owner;
REVOKE ALL ON SCHEMA ddospector_projects_v1 FROM PUBLIC;
CREATE TABLE ddospector_projects_v1.schema_version (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 version integer NOT NULL CHECK(version=1),
 checksum text NOT NULL CHECK(checksum ~ '^[0-9a-f]{64}$'),
 shape text NOT NULL CHECK(shape ~ '^[0-9a-f]{64}$')
);
CREATE TABLE ddospector_projects_v1.projects (
 id uuid PRIMARY KEY,
 revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),
 payload bytea NOT NULL CHECK(octet_length(payload) BETWEEN 1 AND 262144),
 checksum text NOT NULL CHECK(checksum ~ '^[0-9a-f]{64}$')
);
REVOKE ALL ON ALL TABLES IN SCHEMA ddospector_projects_v1 FROM PUBLIC;
GRANT USAGE ON SCHEMA ddospector_projects_v1 TO aiddos_s02;
GRANT SELECT ON ALL TABLES IN SCHEMA ddospector_projects_v1 TO aiddos_s02;
GRANT INSERT, UPDATE(revision, payload, checksum) ON ddospector_projects_v1.projects TO aiddos_s02;
