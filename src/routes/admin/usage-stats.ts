/**
 * Usage stats API routes.
 *
 * GET /admin/usage-stats/summary  — current cumulative totals
 * GET /admin/usage-stats/history  — time-series delta data points
 */

import { Hono } from "hono";
import type { AccountPool } from "../../auth/account-pool.js";
import type { UsageHistoryRange, UsageStatsStore } from "../../auth/usage-stats.js";
import { getOpenCodeUsageLedger } from "../../opencode/usage-store.js";

export function createUsageStatsRoutes(
  pool: AccountPool,
  statsStore: UsageStatsStore,
): Hono {
  const app = new Hono();

  app.get("/admin/usage-stats/summary", (c) => {
    const summary = statsStore.getSummary(pool);
    const opencode = getOpenCodeUsageLedger().summary();
    return c.json({
      ...summary,
      by_provider: {
        codex: {
          total_input_tokens: summary.total_input_tokens,
          total_output_tokens: summary.total_output_tokens,
          total_cached_tokens: summary.total_cached_tokens,
          total_request_count: summary.total_request_count,
          total_estimated_cost_usd: summary.total_estimated_cost_usd,
        },
        opencode,
      },
    });
  });

  app.get("/admin/usage-stats/history", (c) => {
    const granularity = c.req.query("granularity") ?? "hourly";
    if (
      granularity !== "raw" &&
      granularity !== "five_min" &&
      granularity !== "hourly" &&
      granularity !== "daily"
    ) {
      c.status(400);
      return c.json({ error: "Invalid granularity. Must be raw, five_min, hourly, or daily." });
    }

    const hoursStr = c.req.query("hours") ?? "24";
    let hours: UsageHistoryRange;
    if (hoursStr === "all") {
      if (granularity === "raw") {
        c.status(400);
        return c.json({ error: "raw granularity cannot be used with hours=all." });
      }
      hours = "all";
    } else {
      const parsedHours = Number(hoursStr);
      if (!Number.isInteger(parsedHours) || parsedHours < 1) {
        c.status(400);
        return c.json({ error: "hours must be a positive integer or all." });
      }
      hours = parsedHours;
    }

    const provider = c.req.query("provider");
    if (provider && provider !== "codex" && provider !== "opencode" && provider !== "all") {
      c.status(400);
      return c.json({ error: "Invalid provider. Must be codex, opencode, or all." });
    }
    if (provider === "opencode") {
      const ledger = getOpenCodeUsageLedger();
      return c.json({
        provider: "opencode",
        granularity,
        hours,
        data_points: ledger.history(hours, granularity).map((point) => ({
          timestamp: point.timestamp,
          input_tokens: point.input_tokens,
          output_tokens: point.output_tokens,
          cached_tokens: point.cached_tokens,
          image_input_tokens: 0,
          image_output_tokens: 0,
          image_request_count: 0,
          image_request_failed_count: 0,
          estimated_cost_usd: 0,
          request_count: point.request_count,
        })),
        opencode: getOpenCodeUsageLedger().summary(),
      });
    }
    if (provider === "all") {
      const ledger = getOpenCodeUsageLedger();
      return c.json({
        provider: "all",
        granularity,
        hours,
        data_points: statsStore.getHistory(hours, granularity),
        by_provider: {
          codex: { data_points: statsStore.getHistory(hours, granularity) },
          opencode: {
            data_points: ledger.history(hours, granularity),
            summary: ledger.summary(),
          },
        },
      });
    }
    const data_points = statsStore.getHistory(hours, granularity);

    return c.json({
      granularity,
      hours,
      data_points,
    });
  });

  return app;
}
