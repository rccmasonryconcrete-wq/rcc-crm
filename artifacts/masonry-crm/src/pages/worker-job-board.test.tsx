import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { LanguageProvider } from "@/lib/i18n";
import WorkerJobBoard from "./worker-job-board";

function show(jobs: unknown[], status = 200) {
  localStorage.setItem("workerToken", "tok");
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(jobs), { status }));
  vi.stubGlobal("fetch", fetchMock);
  const memory = memoryLocation({ path: "/worker-portal/jobs" });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <LanguageProvider><Router hook={memory.hook}><WorkerJobBoard /></Router></LanguageProvider>
    </QueryClientProvider>,
  );
  return fetchMock;
}
const job = (id: number, firstName: string, projectedStartDate: string | null) =>
  ({ id, firstName, lastName: "Lee", address: "1 Main St", projectType: "Patio", projectedStartDate });

describe("WorkerJobBoard", () => {
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it("lists only assigned jobs, soonest first, with undated jobs last", async () => {
    const fetchMock = show([job(1, "Undated", null), job(2, "Later", "2026-12-28"), job(3, "Soon", "2026-12-21")]);
    const links = await screen.findAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/worker-portal/leads/3", "/worker-portal/leads/2", "/worker-portal/leads/1"]);
    expect(screen.getByText("Monday, December 21")).toBeTruthy();
    expect(fetchMock.mock.calls).toHaveLength(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/worker-portal/leads");
  });

  it("says so when nothing is assigned, and when loading fails", async () => {
    show([]);
    expect(await screen.findByTestId("text-no-assigned-jobs")).toBeTruthy();
    show([], 500);
    expect(await screen.findByRole("alert")).toBeTruthy();
  });
});
