export function installUsageRoutes(app, { readUsage, usageAccounts, onAccountsRefreshed }) {
  const usageError = (error) => ({
    _tag: "UsageReadError",
    reason: error.usageReason ?? "scanFailed",
    detail: error.usageReason ? error.message : "Could not read usage on this Mac.",
  });
  const refreshUsageAccounts = (force = false, instanceId) =>
    usageAccounts.refresh({ force, instanceId, onUpdate: onAccountsRefreshed });
  const withUsageLimits = (providers) => {
    const accounts = usageAccounts.cached();
    return providers.map((provider) => {
      const limits = accounts[provider.instanceId];
      if (!limits) return provider;
      const subscription = limits.externalUsage?.label === "OpenCode Go" ? limits.externalUsage.label : undefined;
      return {
        ...provider, usageLimits: limits,
        ...(subscription ? { auth: { ...provider.auth, label: subscription } } : {}),
      };
    });
  };
  app.get("/api/mobilecodex/usage", async (c) => {
    try {
      const { sinceDay, untilDay, timeZone, refresh } = c.req.query();
      return c.json(await readUsage({ sinceDay, untilDay, timeZone, awaitRefresh: refresh === "1" }));
    } catch (error) {
      const { reason, detail } = usageError(error);
      return c.json({ error: detail }, reason === "invalidWindow" ? 400 : 503);
    }
  });
  app.get("/api/mobilecodex/usage/accounts", async (c) => {
    const cached = usageAccounts.cached();
    if (c.req.query("refresh") !== "1" && cached && Object.keys(cached).length > 0) {
      void refreshUsageAccounts().catch(() => {});
      return c.json(cached);
    }
    try {
      return c.json(await refreshUsageAccounts(c.req.query("refresh") === "1", c.req.query("instanceId")));
    } catch (error) {
      const { reason, detail } = usageError(error);
      return c.json({ error: detail }, reason === "invalidWindow" ? 400 : 503);
    }
  });
  return { usageError, refreshUsageAccounts, withUsageLimits };
}
