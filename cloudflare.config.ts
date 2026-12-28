import { bindings, defineConfig, defineWorker, triggers } from "cf/config";

/**
 * Secret-like files are not read by `cf` and are not part of this file:
 * .dev.vars, .dev.vars.example.
 * `cf dev` still loads .dev.vars locally.
 *
 * D1 migrations metadata (`migrations_dir` in Wrangler) is not part of
 * cloudflare.config.ts. Apply migrations with the directory flag instead:
 *   cf d1 migrations apply 073c0238-db61-40d3-b1ee-3e7555493a72 --dir drizzle
 *   cf d1 migrations apply f95337b1-aff5-455d-a0f9-3293211b1727 --dir drizzle-activation
 * @see https://developers.cloudflare.com/cf/wrangler/migrate/#d1-migrations
 *
 * One config file defines one Worker per evaluation. Select the activation
 * Workers with `--mode activation` / `--mode activation-staging`; the default
 * mode deploys the portal API.
 */

const accountId = "21cac5947e11018d571c18792118b8b0";
// NVIDIA restricted acquisition (POST /nvidia/authorize). Public identifiers
// only: the signer app's client secret lives solely in Secrets Store and is
// never written in this file. Declaring the binding does not create or deploy
// the secret; it is provisioned out of band (docs/ACTIVATION-CONTRACT.md).
const nvidiaAcquisitionEnv = {
	AZURE_TENANT_ID: bindings.text("95f4ac08-65b5-49f3-97b3-b742184acaac"),
	AZURE_NVIDIA_SAS_SIGNER_CLIENT_ID: bindings.text("f12c8096-5577-4010-84f2-cfcd1f474bcb"),
	AZURE_STORAGE_ACCOUNT: bindings.text("sttd242dkfedvehtze"),
	AZURE_NVIDIA_CONTAINER: bindings.text("nvidia-restricted"),
	AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET: bindings.secretsStoreSecret({
		storeId: "2465693561de4b36a543e6a34b89ba42",
		secretName: "AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET",
	}),
};

const portalWorker = defineWorker({
	name: "trackdub-api",
	compatibilityDate: "2025-08-01",
	compatibilityFlags: [
		"nodejs_compat",
	],
	entrypoint: "src/index.ts",
	workersDev: false,
	observability: {
		enabled: true,
	},
	domains: [
		"api.trackdub.com",
	],
	// Reconciles dub jobs with AWS Batch. Does nothing while cloud dubbing isn't configured.
	triggers: [
		triggers.scheduled({ schedule: "*/5 * * * *" }),
	],
	env: {
		APP_ENV: bindings.text("production"),
		PORTAL_ORIGIN: bindings.text("https://portal.trackdub.com"),
		// COGNITO_ISSUER / COGNITO_CLIENT_ID are intentionally absent until
		// cutover. Add both real values here; empty strings would overwrite
		// dashboard values on every deploy.
		// The AWS_* and DUB_PRESETS settings and DUB_PROCESSOR_ENABLED are
		// intentionally absent until the AWS environment is deployed and
		// verified. See "Cloud dubbing" in README.md.
		DB: bindings.d1({
			name: "trackdub_api",
			id: "073c0238-db61-40d3-b1ee-3e7555493a72",
		}),
		CF_VERSION_METADATA: bindings.versionMetadata(),
		BETTER_AUTH_SECRET: bindings.secret(),
		ADMIN_API_TOKEN: bindings.secret(),
	},
});

const activationWorker = defineWorker({
	name: "trackdub-activation",
	compatibilityDate: "2026-07-01",
	compatibilityFlags: [
		"nodejs_compat",
	],
	entrypoint: "src/activation/index.ts",
	workersDev: false,
	observability: {
		enabled: true,
	},
	domains: [
		"activate.trackdub.com",
	],
	env: {
		APP_ENV: bindings.text("production"),
		ACTIVATION_ISSUER: bindings.text("https://activate.trackdub.com"),
		ACTIVATION_AUDIENCE: bindings.text("trackdub-license-prod"),
		SIGNING_KEY_ID: bindings.text("trackdub-prod-2026-08b"),
		DB: bindings.d1({
			name: "trackdub_activation",
			id: "f95337b1-aff5-455d-a0f9-3293211b1727",
		}),
		SIGNING_KEY: bindings.secret(),
		ADMIN_API_TOKEN: bindings.secret(),
		...nvidiaAcquisitionEnv,
	},
});

const activationStagingWorker = defineWorker({
	name: "trackdub-activation-staging",
	compatibilityDate: "2026-07-01",
	compatibilityFlags: [
		"nodejs_compat",
	],
	entrypoint: "src/activation/index.ts",
	workersDev: false,
	observability: {
		enabled: true,
	},
	domains: [
		"activate.trackdub.dev",
	],
	env: {
		APP_ENV: bindings.text("staging"),
		ACTIVATION_ISSUER: bindings.text("https://activate.trackdub.dev"),
		ACTIVATION_AUDIENCE: bindings.text("trackdub-license-staging"),
		SIGNING_KEY_ID: bindings.text("trackdub-staging-2026-09"),
		ALLOW_DEV_LICENSES: bindings.text("true"),
		DB: bindings.d1({
			name: "trackdub_activation_staging",
			id: "d694b5d9-3c04-4534-a9cd-6892967fb5ee",
		}),
		SIGNING_KEY: bindings.secret(),
		ADMIN_API_TOKEN: bindings.secret(),
		...nvidiaAcquisitionEnv,
	},
});

const activationLocalWorker = defineWorker({
	name: "trackdub-activation-local",
	compatibilityDate: "2026-07-01",
	compatibilityFlags: [
		"nodejs_compat",
	],
	entrypoint: "src/activation/index.ts",
	workersDev: false,
	env: {
		APP_ENV: bindings.text("development"),
		ACTIVATION_ISSUER: bindings.text("trackdub://dev-activation"),
		ACTIVATION_AUDIENCE: bindings.text("trackdub-license-dev"),
		SIGNING_KEY_ID: bindings.text("dev-2026-07"),
		ALLOW_DEV_LICENSES: bindings.text("true"),
		DB: bindings.d1({
			name: "trackdub_activation",
			id: "f95337b1-aff5-455d-a0f9-3293211b1727",
		}),
		SIGNING_KEY: bindings.secret(),
		ADMIN_API_TOKEN: bindings.secret(),
		...nvidiaAcquisitionEnv,
	},
});

export default defineConfig(({ mode }) => {
	switch (mode) {
		case "activation":
			return { accountId, worker: activationWorker };
		case "activation-staging":
			return { accountId, worker: activationStagingWorker };
		case "activation-local":
			return { accountId, worker: activationLocalWorker };
		default:
			return { accountId, worker: portalWorker };
	}
});
