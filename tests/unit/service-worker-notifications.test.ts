import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

type WorkerEvent = {
  data?: unknown;
  waitUntil?: (work: Promise<unknown>) => void;
};

type WorkerListener = (event: WorkerEvent) => void;

describe("service-worker notification cleanup", () => {
  it("closes owner reminders without closing contact alerts or tests", async () => {
    const source = await readFile(new URL("../../public/sw.js", import.meta.url), "utf8");
    const listeners = new Map<string, WorkerListener>();
    const ownerReminder = {
      data: { url: "https://sailcheck.test/active" },
      close: vi.fn(),
    };
    const contactAlert = {
      data: { url: "https://sailcheck.test/s/private-responder-token" },
      close: vi.fn(),
    };
    const contactTest = {
      data: { url: "https://sailcheck.test/contact-setup#test=delivery-id" },
      close: vi.fn(),
    };
    const foreignNotification = {
      data: { url: "https://attacker.test/active" },
      close: vi.fn(),
    };
    const clearAppBadge = vi.fn(async () => undefined);
    const workerGlobal = {
      location: { origin: "https://sailcheck.test" },
      navigator: { clearAppBadge },
      registration: {
        getNotifications: vi.fn(async () => [
          ownerReminder,
          contactAlert,
          contactTest,
          foreignNotification,
        ]),
        showNotification: vi.fn(async () => undefined),
      },
      clients: {},
      addEventListener(type: string, listener: WorkerListener) {
        listeners.set(type, listener);
      },
    };
    vm.runInNewContext(source, {
      self: workerGlobal,
      URL,
      Promise,
      Number,
      console,
    });

    const message = listeners.get("message");
    expect(message).toBeDefined();
    let completion: Promise<unknown> | undefined;
    message?.({
      data: { type: "CLEAR_BADGE", closeNotifications: "owner_reminders" },
      waitUntil(work) {
        completion = work;
      },
    });
    await completion;

    expect(clearAppBadge).toHaveBeenCalledOnce();
    expect(ownerReminder.close).toHaveBeenCalledOnce();
    expect(contactAlert.close).not.toHaveBeenCalled();
    expect(contactTest.close).not.toHaveBeenCalled();
    expect(foreignNotification.close).not.toHaveBeenCalled();
  });
});
