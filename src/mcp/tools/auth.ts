import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { renderQrDataUri } from "../../services/walletconnect/qr.js";
import { fromClient } from "../consent.js";
import {
	handleConfigAction,
	handleConnectWallet,
	handleGetAuthStatus,
	handleGetConnectStatus,
	handleLogout,
	type ConfigArgs,
} from "../handlers/auth.js";
import { asTool } from "./as-tool.js";
import { ChainEnum } from "./schemas.js";

export function registerAuthTools(server: McpServer): RegisteredTool[] {
	return [
		server.registerTool(
			"get_auth_status",
			{
				title: "Check Session",
				description:
					"Which wallet FibX signs with, how it signs, and whether the Fibrous API answers. " +
					"`requiresApprovalPerTransaction: true` means the user approves each transaction on their phone. " +
					"`sessionExpired: true` means the user has to log in again before anything can be signed. " +
					"open_fibx already carries this as its `auth` field.",
				inputSchema: z.object({
					chain: ChainEnum.default("base").describe(
						"Chain whose Fibrous API to check. The wallet is the same on all of them"
					),
				}),
				annotations: {
					title: "Check Session",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetAuthStatus)
		),

		server.registerTool(
			"config_action",
			{
				title: "RPC Configuration",
				description:
					"Read or change the RPC endpoint FibX uses for a chain. `list` and `get-rpc` read. `reset-rpc` goes back to the " +
					"built-in endpoints. `set-rpc` asks the user first, because balances, fees and transaction outcomes are " +
					"whatever that endpoint says; it must be HTTPS and serve the right chain. FibX already falls over between " +
					"several public endpoints, so a rate limit is rarely a reason to set one.",
				inputSchema: z.object({
					action: z.enum(["list", "get-rpc", "reset-rpc", "set-rpc"]),
					chain: ChainEnum.optional().describe(
						"Required for get-rpc and set-rpc. reset-rpc without it resets every chain"
					),
					url: z.string().max(2_000).optional().describe("Endpoint URL, for set-rpc"),
				}),
				annotations: {
					title: "RPC Configuration",
					readOnlyHint: false,
					// It replaces whatever endpoint the user chose.
					destructiveHint: true,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool((args: ConfigArgs, { signal }) =>
				handleConfigAction(args, fromClient(server, signal))
			)
		),

		server.registerTool(
			"connect_wallet",
			{
				title: "Connect a Wallet",
				description:
					"Start a WalletConnect pairing, so the user signs with their own wallet (MetaMask, Rabby, Rainbow and others). " +
					"Returns at once with a `wc:` URI and a QR image: show them, then poll get_connect_status with the " +
					"pairingId until it says connected. Replaces the current session. Never pass the URI to anyone but the user: " +
					"whoever opens it becomes the wallet FibX reports.",
				inputSchema: z.object({}),
				annotations: {
					title: "Connect a Wallet",
					readOnlyHint: false,
					// On approval this overwrites the session, whichever it was.
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: true,
				},
			},
			asTool(
				(_args: object, { signal }) => handleConnectWallet(fromClient(server, signal)),
				async ({ uri }) => [await renderQrDataUri(uri)]
			)
		),

		server.registerTool(
			"get_connect_status",
			{
				title: "Check Wallet Pairing",
				description:
					"How a pairing started by connect_wallet stands: pending, connected (with the address), failed (with the reason), " +
					"or unknown when this server did not start it. Poll every few seconds while pending.",
				inputSchema: z.object({
					pairingId: z.string().max(100).describe("From connect_wallet"),
				}),
				annotations: {
					title: "Check Wallet Pairing",
					// Reads a map in this process: no session write, no relay round-trip.
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: false,
				},
			},
			asTool(handleGetConnectStatus)
		),

		server.registerTool(
			"logout",
			{
				title: "Log Out",
				description:
					"End the session on this machine, and the WalletConnect pairing with it. The wallet and its funds are untouched, " +
					"but an imported private key is deleted for good, which the user is asked about first.",
				inputSchema: z.object({}),
				annotations: {
					title: "Log Out",
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool((_args: object, { signal }) => handleLogout(fromClient(server, signal)))
		),
	];
}
