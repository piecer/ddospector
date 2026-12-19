import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { PageProps } from "../../lib/contracts";
import { workspaceFixture } from "../../test/fixtures";
import { SettingsPage } from "./index";

afterEach(() => vi.unstubAllGlobals());
function props(overrides: Partial<PageProps> = {}): PageProps {
  return {
    data: workspaceFixture(),
    locale: "en",
    navigate: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("SettingsPage", () => {
  it.each([
    [
      "en",
      "Settings",
      "Use the language selector in the top bar to switch between English and Korean.",
      "Local development only — not production authentication.",
    ],
    [
      "ko",
      "설정",
      "상단 바의 언어 선택기로 영어와 한국어를 전환하세요.",
      "로컬 개발 전용이며 운영 환경 인증을 제공하지 않습니다.",
    ],
  ] as const)(
    "reports local capabilities without fake toggles in %s",
    (locale, heading, language, boundary) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const data = workspaceFixture();
      data.meta.version = "synthetic-version";
      render(<SettingsPage {...props({ data, locale })} />);
      expect(
        screen.getByRole("heading", { name: heading }),
      ).toBeInTheDocument();
      expect(screen.getByText(language)).toBeInTheDocument();
      expect(screen.getByText(boundary)).toBeInTheDocument();
      expect(screen.getByText("synthetic-version")).toBeInTheDocument();
      expect(screen.getByText("/api/v1")).toBeInTheDocument();
      expect(screen.queryByRole("switch")).not.toBeInTheDocument();
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      const row = screen.getByRole("row", {
        name: locale === "en" ? /Live execution/ : /실제 실행/,
      });
      expect(
        within(row).getByText(locale === "en" ? "Unavailable" : "사용 불가"),
      ).toBeInTheDocument();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("reports admitted runtime capabilities and their remaining gates", () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, {
      live_execution: true,
      test_load: true,
      deterministic_verdict: true,
      mcp_connect: true,
      mcp_tool_call: true,
      llm_inference: true,
    });
    data.meta.live_enabled = true;
    data.meta.mode = "OPERATOR_GATED_OUTBOUND";
    render(<SettingsPage {...props({ data, locale: "ko" })} />);
    for (const name of ["실제 실행", "MCP 연결", "LLM 추론"]) {
      const row = screen.getByRole("row", { name: new RegExp(name) });
      expect(within(row).getByText("사용 가능")).toBeVisible();
    }
    expect(screen.getByText("운영자 게이트 외부 요청")).toBeVisible();
    expect(screen.queryByText("오프라인")).not.toBeInTheDocument();
    expect(screen.getByText(/운영자 게이트로 열려 있습니다/)).toBeVisible();
    expect(screen.getByText(/최대 2개의 순차 시험 부하 요청/)).toBeVisible();
    expect(screen.getByText(/범위가 지정된 MCP 도구 호출/)).toBeVisible();
    expect(screen.getByText(/실제 모델 응답/)).toBeVisible();
  });

  it("links admitted capabilities to their guided configuration pages", () => {
    const data = workspaceFixture();
    Object.assign(data.capabilities, {
      live_execution: true,
      mcp_connect: true,
      llm_inference: true,
    });
    const page = props({ data });
    render(<SettingsPage {...page} />);
    fireEvent.click(screen.getByRole("button", { name: "Configure LIVE" }));
    expect(page.navigate).toHaveBeenCalledWith("runs");
    fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
    expect(page.navigate).toHaveBeenCalledWith("mcp-servers");
    fireEvent.click(screen.getByRole("button", { name: "Configure AI" }));
    expect(page.navigate).toHaveBeenCalledWith("ai-settings");
  });

  it("refreshes actual workspace state and reports failures without success claims", async () => {
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error("Synthetic outage"))
      .mockResolvedValueOnce(undefined);
    const page = props({ refresh });
    render(<SettingsPage {...page} />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh workspace" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not refresh the workspace",
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh workspace" }));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Workspace refreshed",
    );
    expect(refresh).toHaveBeenCalledTimes(2);
    fireEvent.click(
      screen.getByRole("button", { name: "View local audit log" }),
    );
    expect(page.navigate).toHaveBeenCalledWith("audit");
  });
});
