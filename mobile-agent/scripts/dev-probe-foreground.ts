/**
 * dev-probe-foreground.ts — report the real foreground package name on the device.
 *
 * Usage: open the target app manually on the phone (or any app), then:
 *   npx tsx scripts/dev-probe-foreground.ts            # report current foreground
 *   npx tsx scripts/dev-probe-foreground.ts --pkg=android.settings  # (not needed, informational)
 *
 * It starts an in-process Phone Bridge, waits for the device to register,
 * then issues get_app_state once and prints the foreground package name.
 */
import { config, createAppLogger, BridgeServer } from "../src/index.js";
import { executorForBridge } from "../src/mcp/index.js";

const logger = createAppLogger();
const bridge = new BridgeServer({
  host: config.bridgeHost,
  port: config.bridgePort,
  token: config.accessToken,
  taskTimeoutMs: config.taskTimeoutMs,
  deviceOfflineMs: config.deviceOfflineMs,
  logger,
});
await bridge.start();

// Wait up to 20s for the device to come online.
const exec = executorForBridge(bridge, { deviceId: config.deviceId, taskTimeoutMs: 30000, logger });
const deadline = Date.now() + 20000;
while (!exec.isDeviceAvailable()) {
  if (Date.now() > deadline) {
    console.error("[probe] device not online within 20s — is Auto.js 6 bridge.js running on the phone?");
    await bridge.close();
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 500));
}
console.log(`[probe] device ${config.deviceId} online`);

const res = await exec.submit({ action: "get_app_state", params: {} });
console.log("[probe] get_app_state result:");
console.log(JSON.stringify(res, null, 2));
const pkg = (res.data as { current?: { packageName?: string } } | null)?.current?.packageName;
if (pkg) {
  console.log(`\n==> foreground package: ${pkg}`);
  console.log(`Use: phone_launch_app { "package": "${pkg}" }  (package launch verifies foreground on this build)`);
} else {
  console.log("\n==> foreground package unknown — make sure the target app is actually in the foreground and retry.");
}
await bridge.close();
