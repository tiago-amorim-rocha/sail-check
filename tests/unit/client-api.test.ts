import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiError, apiRequest, getCsrfToken, setCsrfToken } from "../../src/client/lib/api";

describe("client API safety timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setCsrfToken(null);
  });

  it("turns a stalled request into a retryable, explicitly unconfirmed timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    );

    const request = apiRequest("/api/sessions/session-1/checkins", {
      method: "POST",
      body: { clientRequestId: "retry-this-same-id" },
      timeoutMs: 50,
    });
    const assertion = expect(request).rejects.toMatchObject({
      code: "NETWORK_TIMEOUT",
      retryable: true,
      message: expect.stringMatching(/No action has been confirmed; retry now/i),
    } satisfies Partial<ApiError>);

    await vi.advanceTimersByTimeAsync(50);
    await assertion;
  });

  it("honours a caller cancellation without misreporting server acceptance", async () => {
    const caller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    );

    const request = apiRequest("/api/sessions/session-1/sos", {
      method: "POST",
      body: { clientRequestId: "retry-this-same-sos-id" },
      signal: caller.signal,
    });
    caller.abort();

    await expect(request).rejects.toMatchObject({
      code: "REQUEST_CANCELLED",
      retryable: true,
      message: expect.stringMatching(/No action has been confirmed/i),
    } satisfies Partial<ApiError>);
  });

  it("uses a role-specific CSRF token without replacing the owner token", async () => {
    setCsrfToken("owner-csrf");
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("contact-csrf");
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: { authenticated: true, csrfToken: "refreshed-contact-csrf" },
            serverTime: new Date().toISOString(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await apiRequest("/api/contact/logout", {
      method: "POST",
      body: {},
      csrfTokenOverride: "contact-csrf",
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getCsrfToken()).toBe("owner-csrf");
  });

  it("preserves default owner CSRF updates and lets a contact read suppress that token", async () => {
    setCsrfToken("owner-csrf");
    const fetchMock = vi
      .fn()
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("owner-csrf");
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              data: { csrfToken: "rotated-owner-csrf" },
              serverTime: new Date().toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      })
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        expect(new Headers(init?.headers).has("X-CSRF-Token")).toBe(false);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              data: { authenticated: false },
              serverTime: new Date().toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      });
    vi.stubGlobal("fetch", fetchMock);

    await apiRequest("/api/owner-mutation", { method: "POST", body: {} });
    expect(getCsrfToken()).toBe("rotated-owner-csrf");

    await apiRequest("/api/contact/session", {
      csrf: false,
      csrfTokenOverride: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCsrfToken()).toBe("rotated-owner-csrf");
  });
});
