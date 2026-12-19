"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { LIVE_RECHECK_MS, nextPollDelay, parseRetryAfter } from "@/lib/status-live";

/** A visibility change or reconnect checks at once, but not more often than this. */
const MIN_GAP_MS = 2_000;

/**
 * Keeps an open public status page current. Every ~8 s while the tab is
 * visible it asks /status/<slug>/live for the current version; if that differs
 * from the version this page was rendered with, it re-renders the page in place
 * with router.refresh() (scroll position and form input are kept).
 *
 * Hidden tabs do not poll; coming back to the tab, or back online, checks at
 * once. Failures back off to a minute and honour Retry-After. Renders nothing.
 */
export function LiveRefresh({ slug, version }: { slug: string; version: string }) {
  const router = useRouter();
  // The version currently on screen. It changes only when a refresh delivers a
  // new render — never on a poll — so a refresh that lands stale data (another
  // server's cache) is retried by the recheck rather than marked as done.
  const rendered = useRef(version);
  useEffect(() => {
    rendered.current = version;
  }, [version]);

  useEffect(() => {
    const url = `/status/${encodeURIComponent(slug)}/live`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight: AbortController | null = null;
    let failures = 0;
    let lastCheck = 0;
    let stopped = false; // unmounted

    const visible = () => document.visibilityState === "visible";
    const schedule = (ms: number) => {
      clearTimeout(timer);
      if (!stopped && visible()) timer = setTimeout(check, ms);
    };

    async function check() {
      if (stopped || !visible()) return;
      clearTimeout(timer);
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      lastCheck = Date.now();
      try {
        const res = await fetch(url, {
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (res.status === 404) {
          // Unpublished or deleted: let the server render what is there now.
          // If the page is gone, that render unmounts this component (and the
          // cleanup stops polling); if it is still there, keep checking.
          failures++;
          router.refresh();
          schedule(nextPollDelay({ failures }));
          return;
        }
        if (!res.ok) {
          failures++;
          schedule(nextPollDelay({ failures, retryAfterMs: parseRetryAfter(res.headers.get("Retry-After")) }));
          return;
        }
        const body = (await res.json()) as { version?: unknown };
        failures = 0;
        if (typeof body.version === "string" && body.version !== rendered.current) {
          router.refresh();
          schedule(LIVE_RECHECK_MS);
          return;
        }
        schedule(nextPollDelay({}));
      } catch {
        if (controller.signal.aborted) return;
        failures++;
        schedule(nextPollDelay({ failures }));
      }
    }

    const checkSoon = () => {
      if (!visible()) {
        clearTimeout(timer);
        return;
      }
      const since = Date.now() - lastCheck;
      if (since >= MIN_GAP_MS) void check();
      else schedule(MIN_GAP_MS - since);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) checkSoon(); // restored from the back/forward cache
    };

    document.addEventListener("visibilitychange", checkSoon);
    window.addEventListener("online", checkSoon);
    window.addEventListener("pageshow", onPageShow);
    lastCheck = Date.now();
    schedule(nextPollDelay({}));

    return () => {
      stopped = true;
      clearTimeout(timer);
      inflight?.abort();
      document.removeEventListener("visibilitychange", checkSoon);
      window.removeEventListener("online", checkSoon);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [slug, router]);

  return null;
}
