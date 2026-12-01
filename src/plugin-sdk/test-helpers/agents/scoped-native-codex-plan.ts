import path from "node:path";
import { authProfileRuntimeMode } from "../../../agents/auth-profiles/runtime-scope.js";
import {
  closeScopedOAuthDelegation,
  createScopedOAuthDelegation,
} from "../../../agents/auth-profiles/scoped-oauth-delegation.js";
import type { AuthProfileStore } from "../../../agents/auth-profiles/types.js";
import {
  createEmptyAgentDiscoveryStores,
  resolveModelAsync,
} from "../../../agents/embedded-agent-runner/model.js";
import { resolveDynamicModelAuthProfile } from "../../../agents/embedded-agent-runner/model.registry-resolution.js";
import { augmentModelCatalogWithAgentHarness } from "../../../agents/harness/model-catalog.js";
import { resolveAgentHarnessPolicy } from "../../../agents/harness/policy.js";
import {
  buildAgentHarnessSupportContext,
  projectPreparedModelProvider,
} from "../../../agents/harness/support.js";
import type { AgentHarness } from "../../../agents/harness/types.js";
import { findModelInCatalog } from "../../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../../agents/model-catalog.types.js";
import { resolveDefaultModelForAgent } from "../../../agents/model-selection-config.js";
import { buildAgentRuntimePlan } from "../../../agents/runtime-plan/build.js";
import { createPreparedRuntimeModelMaterializer } from "../../../agents/runtime-plan/credential-scoped-model.js";
import { prepareAgentRuntimeAuth } from "../../../agents/runtime-plan/prepare-auth.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { withSqliteReadOnlyWorkerScope } from "../../../infra/sqlite-readonly-worker.js";
import type { Model } from "../../../llm/types.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";

type CatalogHarness = Pick<
  AgentHarness,
  "id" | "label" | "authBootstrap" | "supports" | "loadModelCatalog" | "readModelCatalogReadiness"
>;

type FixtureInput = {
  harness: CatalogHarness;
  agentDir: string;
  workspaceDir: string;
  store: AuthProfileStore;
  explicitOrder: boolean;
  model: Model<"openai-chatgpt-responses">;
};

/** Synthetic owner only; keeps actual host selection, route planning and scope lifetime together. */
async function prepareFixture(input: FixtureInput, profileId: string) {
  const { harness, agentDir, workspaceDir, store, model } = input;
  const metadataSnapshot = createPluginMetadataSnapshotFixture();
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        model: { primary: "openai/gpt-5.6-sol" },
        models: { "openai/gpt-5.6-sol": { agentRuntime: { id: "codex" } } },
        sandbox: { mode: "off" },
      },
    },
    ...(input.explicitOrder ? { auth: { order: { openai: [profileId] } } } : {}),
    tools: { web: { search: { enabled: false } } },
  };
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses.push({
    pluginId: "codex",
    source: "test",
    harness: {
      ...harness,
      runAttempt: async () => {
        throw new Error("Use the real extension attempt outside this catalog fixture");
      },
    },
  });
  // These are already-known host inventory facts, not native discovery results.
  const subscription: ModelCatalogEntry = {
    provider: model.provider,
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: model.baseUrl,
  };
  const platform: ModelCatalogEntry = {
    ...subscription,
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
  };
  const selected = resolveDefaultModelForAgent({
    cfg: config,
    agentId: "main",
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  });
  const catalog = await augmentModelCatalogWithAgentHarness({
    cfg: config,
    agentId: "main",
    agentDir,
    workspaceDir,
    defaultProvider: selected.provider,
    defaultModel: `${selected.provider}/${selected.model}`,
    snapshot: {
      entries: [subscription],
      routeVariants: [subscription, platform],
      staticEntries: [subscription, platform],
    },
    pluginRegistry: registry,
    onError: (error) => {
      throw error;
    },
  });
  const selectedRow = findModelInCatalog(catalog.entries, selected.provider, selected.model);
  if (!selectedRow) {
    throw new Error("Configured model disappeared after native catalog acquisition");
  }
  const harnessPolicy = resolveAgentHarnessPolicy({
    provider: selected.provider,
    modelId: selected.model,
    modelApi: selectedRow.api,
    modelBaseUrl: selectedRow.baseUrl,
    config,
    agentId: "main",
    env: {},
  });
  // Exercise the credential-scoped metadata seam used before the auth plan
  // exists, and again when the selected ID is forwarded without a prepared mode.
  // Neither lookup is allowed to materialize a physical OAuth row.
  const lookup = {
    provider: selected.provider,
    modelId: selected.model,
    cfg: config,
    agentDir,
  };
  const { automaticAuth, selectedAuth, missingProfileError } = await withSqliteReadOnlyWorkerScope(
    async () => {
      const automaticAuth = await resolveDynamicModelAuthProfile(lookup);
      const selectedAuth = await resolveDynamicModelAuthProfile({
        ...lookup,
        authProfileId: automaticAuth.authProfileId,
      });
      const missingProfileError: unknown = await resolveDynamicModelAuthProfile({
        ...lookup,
        authProfileId: "openai:synthetic-missing",
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      return { automaticAuth, selectedAuth, missingProfileError };
    },
  );
  // The known host model is a captured in-memory generation. The auth metadata
  // above used the actual read-only store owner against the isolated test path.
  const stores = createEmptyAgentDiscoveryStores();
  const modelRegistry = stores.modelRegistry.fork(
    stores.authStorage,
    new Map([[model.provider, [model]]]),
  );
  const resolved = await resolveModelAsync(selected.provider, selected.model, agentDir, config, {
    authStorage: stores.authStorage,
    modelRegistry,
    agentId: "main",
    workspaceDir,
    agentRuntimeId: harnessPolicy.runtime,
    skipAgentDiscovery: true,
    skipProviderRuntimeHooks: true,
    modelIdSource: "selected",
  });
  const resolvedModel = resolved.model;
  if (!resolvedModel) {
    throw new Error(resolved.error);
  }
  const prepared = prepareAgentRuntimeAuth({
    provider: resolved.logicalRef.provider,
    modelId: resolved.logicalRef.model,
    modelApi: resolvedModel.api,
    modelBaseUrl: resolvedModel.baseUrl,
    observedRoutes: catalog.routeVariants.filter(
      (row) => row.provider === selected.provider && row.id === selected.model,
    ),
    config,
    agentId: "main",
    agentDir,
    workspaceDir,
    metadataSnapshot,
    env: {},
    authProfileStore: store,
    harnessId: harness.id,
    harnessRuntime: harnessPolicy.runtime,
    harnessAuthBootstrap: harness.authBootstrap,
  });
  const route = prepared.plan.modelRoute;
  if (!route) {
    throw new Error("Configured native model did not yield a concrete auth route");
  }
  // The previous fixture assigned the route directly. Exercise the real
  // materializer instead, including the credential-scoped re-resolution.
  const { materialize } = createPreparedRuntimeModelMaterializer({
    provider: selected.provider,
    modelId: selected.model,
    config,
    workspaceDir,
    metadataSnapshot,
    getModel: () => resolvedModel,
    nativeModelOwned: false,
    providerUsesProfileScopedModelMetadata: true,
    resolveModel: ({ config: routedConfig, authProfileId, authProfileMode }) =>
      resolveModelAsync(selected.provider, selected.model, agentDir, routedConfig, {
        ...stores,
        modelRegistry,
        agentId: "main",
        workspaceDir,
        agentRuntimeId: harnessPolicy.runtime,
        authProfileId,
        authProfileMode,
        skipAgentDiscovery: true,
        skipProviderRuntimeHooks: true,
        modelIdSource: "selected",
      }),
  });
  const routedModel = await materialize(prepared.plan);
  const support = harness.supports(
    buildAgentHarnessSupportContext({
      provider: selected.provider,
      modelId: selected.model,
      config,
      agentId: "main",
      requestedRuntime: harnessPolicy.runtime,
      preparedModelProvider: true,
      modelProvider: projectPreparedModelProvider({
        model: routedModel,
        plan: prepared.plan,
        attemptKind: prepared.attempts[0]?.kind,
      }),
    }),
  );
  const runtimePlan = buildAgentRuntimePlan({
    provider: selected.provider,
    modelId: selected.model,
    model: routedModel,
    config,
    agentId: "main",
    agentDir,
    workspaceDir,
    harnessId: harness.id,
    harnessRuntime: harnessPolicy.runtime,
    preparedAuthPlan: prepared.plan,
    metadataSnapshot,
  });
  return {
    config,
    catalog,
    selected,
    selectedRow,
    automaticAuth,
    selectedAuth,
    missingProfileError,
    harnessPolicy,
    support,
    prepared,
    runtimePlan,
    model: routedModel,
    profileId,
  };
}

/** Only fixture-generated authority is admitted; no actual credentials or generic scope constructor exported. */
export async function withSyntheticScopedNativeCodexPlanForTest(
  input: FixtureInput,
  run: (fixture: Awaited<ReturnType<typeof prepareFixture>>) => Promise<void>,
): Promise<void> {
  const profileId = "openai:synthetic-native-plan";
  const accountId = "synthetic-workspace";
  const expires = Date.now() + 300_000;
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(expires / 1000),
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url");
  const scope = createScopedOAuthDelegation([
    {
      profileId,
      provider: "openai",
      route: "native-codex",
      credential: {
        type: "oauth",
        provider: "openai",
        access: `e30.${payload}.synthetic-plan-signature`,
        refresh: "synthetic-plan-refresh",
        accountId,
        expires,
      },
      assertCurrent: () => "current",
    },
  ]);
  try {
    await authProfileRuntimeMode.run(
      {
        kind: "agent-dir",
        agentDir: input.agentDir,
        sharedStore: input.store,
        env: {
          HOME: input.agentDir,
          OPENCLAW_STATE_DIR: path.join(input.agentDir, "isolated-state"),
        },
        oauthDelegation: scope,
      },
      async () => run(await prepareFixture(input, profileId)),
    );
  } finally {
    await closeScopedOAuthDelegation(scope);
  }
}
