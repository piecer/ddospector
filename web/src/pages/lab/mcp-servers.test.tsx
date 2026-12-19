import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { api } from "../../lib/api";
import { effectJournal } from "../../lib/effect-journal";
import type { McpServer, PageProps } from "../../lib/contracts";
import { workspaceFixture } from "../../test/fixtures";
import { McpServersPage } from "./index";

afterEach(() => {
  vi.unstubAllGlobals();
  effectJournal.resetForTest();
});
function props(overrides: Partial<PageProps> = {}): PageProps {
  return {
    data: workspaceFixture(),
    locale: "en",
    navigate: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
// Explicitly synthetic: saved endpoint text must never become a network destination.
const server: McpServer = {
  id: "synthetic-mcp",
  name: "Synthetic observer",
  endpoint: "https://mcp.example.test/mcp",
  transport: "streamable_http",
  usage_instructions:
    "Read measurements only. Ask for approval before any operation.",
  status: "draft",
  tools_count: 0,
  created_at: "2026-10-09T00:00:00Z",
};
function enterServer() {
  fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: server.name },
  });
  fireEvent.change(screen.getByLabelText("HTTP(S) endpoint"), {
    target: { value: server.endpoint },
  });
  fireEvent.change(screen.getByLabelText("AI usage instructions"), {
    target: { value: server.usage_instructions },
  });
}

describe("McpServersPage", () => {
  it.each([
    ["mcp-connect", "MCP_CONNECT_EFFECT_UNKNOWN"],
    ["mcp-tool", "MCP_TOOL_EFFECT_UNKNOWN"],
  ] as const)("fences every MCP effect workflow after remount for %s", async (kind, code) => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    await expect(effectJournal.dispatch(kind, { kind }, async () => {
      throw new Error(code);
    })).rejects.toThrow(code);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props({ data })} />);
    expect(screen.getByText(/MCP connection or tool outcome is uncertain/)).toBeVisible();
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    expect(screen.getByRole("button", { name: "Validate connection" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("defaults to a guided connection decision and keeps JSON in advanced mode", () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    render(<McpServersPage {...props({ data })} />);

    expect(screen.getByRole("button", { name: "Guided decision" })).toBeVisible();
    expect(screen.queryByLabelText("Operator decision document")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    expect(screen.getByText("Decision generated from the selected draft")).toBeVisible();
    expect(screen.getAllByText(server.endpoint)).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Validate connection" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Raw JSON" }));
    expect(screen.getByLabelText("Operator decision document")).toBeVisible();
  });

  it("accepts 64 astral operator scalars in the actual input", () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.change(screen.getByLabelText("Operator name"), {
      target: { value: "🌍".repeat(64) },
    });
    expect(screen.getByLabelText("Operator name")).toHaveValue("🌍".repeat(64));
    expect(screen.getByRole("button", { name: "Validate connection" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Operator name"), {
      target: { value: "🌍".repeat(65) },
    });
    expect(screen.getByRole("button", { name: "Validate connection" })).toBeDisabled();
  });

  it("discards a late connection validation after the operator identity changes", async () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(pending);
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    fireEvent.change(screen.getByLabelText("Operator name"), {
      target: { value: "other-operator" },
    });
    release(new Response(JSON.stringify({
      status: "VALIDATED",
      validation_id: "00000000-0000-4000-8000-000000000001",
      kind: "MCP_CONNECT",
      summary: {
        server_id: server.id,
        endpoint: server.endpoint,
        discovery_only: true,
        requests_planned: 3,
      },
      expires_unix_ms: Date.now() + 60000,
      confirmation_required: true,
    }), { status: 200 }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Validate connection" })).toBeEnabled());
    expect(screen.queryByText("Validation passed · confirmation required")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and connect" })).toBeDisabled();
  });

  it("retires a single-use connection confirmation before an effect request can fail", async () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "VALIDATED",
        validation_id: "00000000-0000-4000-8000-000000000001",
        kind: "MCP_CONNECT",
        summary: {
          server_id: server.id,
          endpoint: server.endpoint,
          discovery_only: true,
          requests_planned: 3,
        },
        expires_unix_ms: Date.now() + 60000,
        confirmation_required: true,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "CONFIRMED",
        kind: "MCP_CONNECT",
        confirmation_token: "abcdefghijklmnopqrstuvwxyz0123456789_-",
        confirmed_by: "operator",
        expires_unix_ms: Date.now() + 60000,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: "MCP_UNAVAILABLE",
        message: "unavailable",
      }), { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    await screen.findByText("Validation passed · confirmation required");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("MCP_UNAVAILABLE");
    expect(screen.queryByText("Validation passed · confirmation required")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and connect" })).toBeDisabled();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("retires connection validation before a malformed confirmation response", async () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "VALIDATED",
        validation_id: "00000000-0000-4000-8000-000000000001",
        kind: "MCP_CONNECT",
        summary: {
          server_id: server.id,
          endpoint: server.endpoint,
          discovery_only: true,
          requests_planned: 3,
        },
        expires_unix_ms: Date.now() + 60000,
        confirmation_required: true,
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "BROKEN" })));
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    await screen.findByText("Validation passed · confirmation required");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid operator confirmation response");
    expect(screen.queryByText("Validation passed · confirmation required")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and connect" })).toBeDisabled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch a connection after confirmation resolves on an unmounted page", async () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "VALIDATED",
        validation_id: "00000000-0000-4000-8000-000000000001",
        kind: "MCP_CONNECT",
        summary: {
          server_id: server.id, endpoint: server.endpoint,
          discovery_only: true, requests_planned: 3,
        },
        expires_unix_ms: Date.now() + 60000,
        confirmation_required: true,
      })))
      .mockReturnValueOnce(pending);
    vi.stubGlobal("fetch", fetch);
    const view = render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    await screen.findByText("Validation passed · confirmation required");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and connect" }));
    view.unmount();
    release(new Response(JSON.stringify({
      status: "CONFIRMED", kind: "MCP_CONNECT",
      confirmation_token: "abcdefghijklmnopqrstuvwxyz0123456789_-",
      confirmed_by: "operator", expires_unix_ms: Date.now() + 60000,
    })));
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a dispatched connection terminal receipt after the page unmounts", async () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "VALIDATED", validation_id: "00000000-0000-4000-8000-000000000001",
        kind: "MCP_CONNECT", summary: {
          server_id: server.id, endpoint: server.endpoint,
          discovery_only: true, requests_planned: 3,
        }, expires_unix_ms: Date.now() + 60000, confirmation_required: true,
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "CONFIRMED", kind: "MCP_CONNECT",
        confirmation_token: "abcdefghijklmnopqrstuvwxyz0123456789_-",
        confirmed_by: "operator", expires_unix_ms: Date.now() + 60000,
      })))
      .mockReturnValueOnce(pending);
    vi.stubGlobal("fetch", fetch);
    const view = render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    await screen.findByText("Validation passed · confirmation required");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and connect" }));
    await waitFor(() => expect(effectJournal.snapshot()["mcp-connect"]?.status).toBe("pending"));
    view.unmount();
    release(new Response(JSON.stringify({
      status: "CONNECTED", endpoint: server.endpoint,
      server_info: { name: "observer", version: "1" }, tools_discovered: 0,
      tool_names: [], tools: [], requests_made: 3, session: null,
      source: "ACTUAL_SERVER_RESPONSE", authority: "OPERATOR_CONFIRMED_CONNECTION",
      device_control: "NOT_IMPLEMENTED",
    })));
    await waitFor(() => expect(effectJournal.snapshot()["mcp-connect"]).toMatchObject({
      status: "success", snapshot: { kind: "MCP_CONNECT" },
    }));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    "",
    "ftp://mcp.test",
    "https://u:p@mcp.test",
    "https://mcp.test/#fragment",
    "https://mcp.test/#",
    "https://@mcp.test",
    "not a URL",
    "https://mcp.test/" + "x".repeat(512),
  ])(
    "rejects unsafe HTTP endpoint %j without calling the API",
    async (endpoint) => {
      const fetch = vi.fn(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetch);
      render(<McpServersPage {...props()} />);
      enterServer();
      fireEvent.change(screen.getByLabelText("HTTP(S) endpoint"), {
        target: { value: endpoint },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Enter an HTTP(S) URL",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("switches to a registry identifier and saves stdio metadata, never a command", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const page = props();
    render(<McpServersPage {...page} />);
    enterServer();
    fireEvent.change(screen.getByLabelText("Transport"), {
      target: { value: "stdio" },
    });
    expect(screen.getByLabelText("Registered server ID")).toHaveValue("");
    expect(screen.queryByLabelText("HTTP(S) endpoint")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Use a registered identifier, not an executable path or shell command.",
      ),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Registered server ID"), {
      target: { value: "lab-observer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(page.refresh).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/mcp-servers",
      expect.objectContaining({
        body: JSON.stringify({
          name: server.name,
          endpoint: "lab-observer",
          transport: "stdio",
          usage_instructions: server.usage_instructions,
        }),
      }),
    );
  });

  it.each([
    "node server.js",
    "/usr/bin/python",
    "UPPER",
    "bad_id",
    "a".repeat(65),
  ])("rejects non-registry stdio endpoint %j", async (endpoint) => {
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props()} />);
    enterServer();
    fireEvent.change(screen.getByLabelText("Transport"), {
      target: { value: "stdio" },
    });
    fireEvent.change(screen.getByLabelText("Registered server ID"), {
      target: { value: endpoint },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Use 1–64 lowercase letters, digits, or hyphens",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["Name", " ", "Name must contain 1–120 characters"],
    ["Name", "x".repeat(121), "Name must contain 1–120 characters"],
    [
      "AI usage instructions",
      "  ",
      "Usage instructions must contain 1–8,000 characters",
    ],
    [
      "AI usage instructions",
      "x".repeat(8001),
      "Usage instructions must contain 1–8,000 characters",
    ],
  ])("bounds required %s", async (label, value, error) => {
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props()} />);
    enterServer();
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a rejected draft and reports the failure in Korean", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ message: "Synthetic API rejection" }), {
          status: 400,
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const page = props({ locale: "ko" });
    render(<McpServersPage {...page} />);
    fireEvent.click(screen.getByRole("button", { name: "MCP 서버 추가" }));
    fireEvent.change(screen.getByLabelText("이름"), {
      target: { value: server.name },
    });
    fireEvent.change(screen.getByLabelText("HTTP(S) 엔드포인트"), {
      target: { value: server.endpoint },
    });
    fireEvent.change(screen.getByLabelText("AI 사용 지침"), {
      target: { value: server.usage_instructions },
    });
    fireEvent.click(screen.getByRole("button", { name: "초안 저장" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "초안을 저장하지 못했습니다",
    );
    expect(screen.getByLabelText("AI 사용 지침")).toHaveValue(
      server.usage_instructions,
    );
    expect(page.refresh).not.toHaveBeenCalled();
  });

  it("offers only a refresh retry after a successful create and failed refresh", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error("Synthetic refresh failure"))
      .mockResolvedValueOnce(undefined);
    render(<McpServersPage {...props({ refresh })} />);
    enterServer();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Draft saved, but the workspace could not refresh",
    );
    expect(screen.getByLabelText("AI usage instructions")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("enforces the registry draft count limit", () => {
    const data = workspaceFixture();
    data.mcp_servers = Array.from({ length: 100 }, (_, index) => ({
      ...server,
      id: `synthetic-${index}`,
    }));
    render(<McpServersPage {...props({ data })} />);
    expect(
      screen.getByRole("button", { name: "Add MCP server" }),
    ).toBeDisabled();
    expect(
      screen.getByText("MCP server limit reached (100 drafts)."),
    ).toBeInTheDocument();
  });

  it.each([
    [
      "en",
      "No MCP server drafts yet",
      "Connect",
      "MCP connections are unavailable in this local draft workspace.",
    ],
    [
      "ko",
      "등록된 MCP 서버 초안이 없습니다",
      "연결",
      "이 로컬 초안 워크스페이스에서는 MCP 연결을 사용할 수 없습니다.",
    ],
  ] as const)(
    "shows an honest empty state and disabled connection in %s",
    (locale, heading, connect, reason) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      render(<McpServersPage {...props({ locale })} />);
      expect(
        screen.getByRole("heading", { name: heading }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: connect })).toBeDisabled();
      expect(screen.getByText(reason)).toBeInTheDocument();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("validates, requests operator confirmation, then connects", async () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, { mcp_connect: true });
    data.mcp_servers = [server];
    let releaseToolCall!: (value: Response) => void;
    const pendingToolCall = new Promise<Response>((resolve) => { releaseToolCall = resolve; });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "VALIDATED",
        validation_id: "00000000-0000-4000-8000-000000000001",
        kind: "MCP_CONNECT",
        summary: {
          server_id: server.id,
          endpoint: server.endpoint,
          discovery_only: true,
          requests_planned: 3,
        },
        expires_unix_ms: 1770000300000,
        confirmation_required: true,
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "CONFIRMED",
        kind: "MCP_CONNECT",
        confirmation_token: "abcdefghijklmnopqrstuvwxyz0123456789_-",
        confirmed_by: "operator-1",
        expires_unix_ms: 1770000300000,
      })))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({
          status: "CONNECTED",
          endpoint: server.endpoint,
          server_info: { name: "fixture-observer", version: "1.0.0" },
          tools_discovered: 1,
          tool_names: ["read_counter"],
          tools: [{
            name: "read_counter",
            input_schema: { type: "object", properties: {}, additionalProperties: false },
          }],
          requests_made: 3,
          session: "session-fixture",
          source: "ACTUAL_SERVER_RESPONSE",
          authority: "OPERATOR_CONFIRMED_CONNECTION",
          device_control: "NOT_IMPLEMENTED",
        }),
        { status: 200 },
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "VALIDATED",
        validation_id: "00000000-0000-4000-8000-000000000002",
        kind: "MCP_TOOL_CALL",
        summary: {
          server_id: server.id,
          endpoint: server.endpoint,
          tool_name: "read_counter",
          arguments: {},
          requests_planned: 4,
        },
        expires_unix_ms: 1770000300000,
        confirmation_required: true,
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "CONFIRMED",
        kind: "MCP_TOOL_CALL",
        confirmation_token: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-",
        confirmed_by: "operator-1",
        expires_unix_ms: 1770000300000,
      })))
      .mockReturnValueOnce(pendingToolCall);
    vi.stubGlobal("fetch", fetch);
    render(<McpServersPage {...props({ data })} />);
    fireEvent.change(screen.getByLabelText("Server to connect"), {
      target: { value: server.id },
    });
    fireEvent.change(screen.getByLabelText("Operator name"), {
      target: { value: "operator-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate connection" }));
    expect(await screen.findByText("Validation passed · confirmation required")).toBeVisible();
    expect(screen.getByText("Handshake and tool discovery only")).toBeVisible();
    expect(screen.getByText("Advanced · exact decision summary").closest("details"))
      .not.toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and connect" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Connected to fixture-observer",
    );
    expect(screen.getAllByText("read_counter")).toHaveLength(2);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      `/api/v1/mcp/servers/${server.id}/validate`,
      expect.objectContaining({ method: "POST" }),
    );
    const connectBody = JSON.parse((fetch.mock.calls[2][1] as RequestInit).body as string);
    expect(connectBody).toMatchObject({
      server_id: server.id,
      decision: {
        schema_version: 1,
        kind: "MCP_CONNECT",
        server_id: server.id,
        endpoint: server.endpoint,
        confirmed_by: "operator-1",
        discovery_only: true,
      },
      confirmation_token: "abcdefghijklmnopqrstuvwxyz0123456789_-",
    });
    expect(connectBody.decision.confirmed_unix_ms).toEqual(expect.any(Number));
    fireEvent.change(screen.getByLabelText("Tool"), {
      target: { value: "read_counter" },
    });
    expect(screen.getByText("Advertised input contract")).toBeVisible();
    expect(screen.getByText(/additionalProperties/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Validate tool call" }));
    expect(await screen.findByText("Tool call validated · confirmation required")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and call tool" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(6));
    expect(screen.getByLabelText("Server to connect")).toBeDisabled();
    expect(screen.getByLabelText("Operator name")).toBeDisabled();
    expect(screen.getByLabelText("Tool")).toBeDisabled();
    expect(screen.getByLabelText("Tool arguments JSON")).toBeDisabled();
    releaseToolCall(new Response(JSON.stringify({
        status: "CALLED",
        endpoint: server.endpoint,
        tool_name: "read_counter",
        result: { content: [{ type: "text", text: "counter=0" }], isError: false },
        requests_made: 4,
        source: "ACTUAL_SERVER_RESPONSE",
        authority: "OPERATOR_CONFIRMED_TOOL_CALL",
        device_control: "OPERATOR_CONFIRMED",
      })));
    expect(await screen.findByText("Actual tool result")).toBeVisible();
    expect(effectJournal.snapshot()["mcp-tool"]).toMatchObject({
      status: "success",
      snapshot: { kind: "MCP_TOOL_CALL" },
    });
    const result = screen.getByRole("group", { name: "Actual tool result" });
    expect(within(result).getByText("Endpoint")).toBeVisible();
    expect(within(result).getByText(server.endpoint)).toBeVisible();
    expect(within(result).getByText("Tool")).toBeVisible();
    expect(within(result).getByText("Requests")).toBeVisible();
    expect(within(result).getByText("counter=0")).toBeVisible();
    const raw = within(result).getByText("Complete tool result (JSON)").closest("details");
    expect(raw).not.toHaveAttribute("open");
  });

  it("saves usage instructions through the actual wrapper and reads back real workspace data", async () => {
    const initial = workspaceFixture();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(server), { status: 201 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...initial, mcp_servers: [server] })),
      );
    vi.stubGlobal("fetch", fetch);
    const navigate = vi.fn();
    function Harness() {
      const [data, setData] = useState(initial);
      return (
        <McpServersPage
          {...props({
            data,
            navigate,
            refresh: async () => setData(await api.getWorkspace()),
          })}
        />
      );
    }
    render(<Harness />);
    enterServer();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "/api/v1/mcp-servers",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          name: server.name,
          endpoint: server.endpoint,
          transport: server.transport,
          usage_instructions: server.usage_instructions,
        }),
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "/api/v1/workspace",
      expect.objectContaining({ method: "GET" }),
    );
    expect(screen.getByText("Draft · not connected")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: `View instructions: ${server.name}` }),
    );
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(server.usage_instructions),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "Instructions are context, not execution authority.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Assign in Agent workspace" }),
    );
    expect(navigate).toHaveBeenCalledWith("agent");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
