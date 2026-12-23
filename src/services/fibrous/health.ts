import { z } from "zod";
import { FIBROUS_BASE_URL } from "../../lib/config.js";
import { fetchJson } from "../../lib/fetch.js";
import { plainText } from "../../lib/text.js";
import type { ChainConfig } from "../chain/constants.js";

const healthSchema = z.object({ message: z.string() });

/** What the Fibrous API says about itself, or null when it does not answer. */
export async function checkHealth(chain: ChainConfig): Promise<string | null> {
	try {
		const body = await fetchJson(`${FIBROUS_BASE_URL}/${chain.fibrousNetwork}/v2/healthcheck`, {
			timeoutMs: 10_000,
			retries: 0,
		});
		return plainText(healthSchema.parse(body).message, 100);
	} catch {
		return null;
	}
}
