// Managed-policy and subscription identity checks, including the Mac's recorded MDM requirements.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { classifyCodexPolicy, codexAccountIdentity } from '../../src/adapters/codex/policy';
import type { PlanType } from '../../src/adapters/codex/protocol/PlanType';
import type {
  ApprovalsReviewer,
  ConfigLayerSource,
  ConfigReadResponse,
  ConfigRequirements,
  ConfigRequirementsReadResponse,
  GetAccountResponse,
} from '../../src/adapters/codex/protocol/v2';

const recorded = JSON.parse(readFileSync(`${import.meta.dir}/fixtures/requirements-managed.json`, 'utf8')) as {
  'configRequirements/read': ConfigRequirementsReadResponse;
  'config/read': ConfigReadResponse;
};
const requirements = recorded['configRequirements/read'];
const config = recorded['config/read'];

function layers(...sources: ConfigLayerSource[]): ConfigReadResponse {
  return { ...config, layers: sources.map((name) => ({ name, version: 'test', config: {}, disabledReason: null })) };
}

function restricted(
  overrides: Partial<ConfigRequirements & { allowedApprovalsReviewers: ApprovalsReviewer[] | null }>,
) {
  return { requirements: { ...requirements.requirements!, ...overrides } };
}

describe('classifyCodexPolicy', () => {
  test('the recorded MDM sample is managed, reserves no approvals and is ready', () => {
    expect(config.layers?.some((layer) => layer.name.type === 'legacyManagedConfigTomlFromMdm')).toBe(true);
    // This Mac's profile: sandbox modes, remote control and features, and nothing at all about approvals.
    expect(requirements.requirements).toMatchObject({
      allowedSandboxModes: ['read-only', 'workspace-write'],
      allowRemoteControl: false,
      featureRequirements: { browser_use_external: false, computer_use: false },
      allowedApprovalPolicies: null,
      allowedApprovalsReviewers: null,
    });
    expect(classifyCodexPolicy({ requirements, config })).toEqual({
      managedPolicy: true,
      approvalsReservedToOwner: false,
      problem: null,
    });
  });

  test('user, system and sessionFlags alone are unmanaged', () => {
    expect(
      classifyCodexPolicy({
        requirements: { requirements: null },
        config: layers(
          { type: 'user', file: '/tmp/config.toml', profile: null },
          { type: 'system', file: '/etc/codex/config.toml' },
          { type: 'sessionFlags' },
        ),
      }),
    ).toEqual({ managedPolicy: false, approvalsReservedToOwner: false, problem: null });
    expect(classifyCodexPolicy({ requirements, config: layers() }).managedPolicy).toBe(true);
  });

  const managed: ConfigLayerSource[] = [
    { type: 'mdm', domain: 'test', key: 'test' },
    { type: 'enterpriseManaged', id: 'test', name: 'test' },
    { type: 'legacyManagedConfigTomlFromFile', file: '/tmp/managed.toml' },
    { type: 'legacyManagedConfigTomlFromMdm' },
  ];
  for (const source of managed) {
    // Managed configuration that says nothing about approvals leaves them to whoever the hub allows (6.10).
    test(`${source.type} alone is managed and reserves no approvals`, () => {
      expect(classifyCodexPolicy({ requirements: { requirements: null }, config: layers(source) })).toEqual({
        managedPolicy: true,
        approvalsReservedToOwner: false,
        problem: null,
      });
    });
  }

  test('an unknown layer type and missing layers count as managed', () => {
    const unknown = { type: 'cloudManaged' } as unknown as ConfigLayerSource;
    expect(classifyCodexPolicy({ requirements: { requirements: null }, config: layers(unknown) })).toEqual({
      managedPolicy: true,
      approvalsReservedToOwner: false,
      problem: null,
    });
    expect(classifyCodexPolicy({ requirements: { requirements: null }, config: { ...config, layers: null } })).toEqual({
      managedPolicy: true,
      approvalsReservedToOwner: false,
      problem: null,
    });
  });

  test('web search turned on by a managed layer is a problem; disabled, or set by the user, is not', () => {
    const mdm: ConfigLayerSource = { type: 'legacyManagedConfigTomlFromMdm' };
    const user: ConfigLayerSource = { type: 'user', file: '/tmp/config.toml', profile: null };
    const webSearch = (value: 'live' | 'cached' | 'disabled', name: ConfigLayerSource): ConfigReadResponse => ({
      ...config,
      config: { ...config.config, web_search: value } as ConfigReadResponse['config'],
      origins: { ...config.origins, web_search: { name, version: 'test' } },
    });
    expect(classifyCodexPolicy({ requirements, config: webSearch('live', mdm) })).toEqual({
      managedPolicy: true,
      approvalsReservedToOwner: false,
      problem: 'managed policy turns on web search',
    });
    expect(classifyCodexPolicy({ requirements, config: webSearch('cached', mdm) }).problem).toBe(
      'managed policy turns on web search',
    );
    expect(classifyCodexPolicy({ requirements, config: webSearch('disabled', mdm) }).problem).toBeNull();
    expect(classifyCodexPolicy({ requirements, config: webSearch('live', user) }).problem).toBeNull();
  });

  test('either failed read counts as managed without itself blocking readiness', () => {
    // An unread requirements call leaves the policy on approvals unknown, which reserves them; an unread config
    // call does not, since the requirements answered for themselves.
    const cases = [
      [{ requirements: null, config: layers() }, true],
      [{ requirements: { requirements: null }, config: null }, false],
      [{ requirements: null, config: null }, true],
    ] as const;
    for (const [input, approvalsReservedToOwner] of cases)
      expect(classifyCodexPolicy(input)).toEqual({ managedPolicy: true, approvalsReservedToOwner, problem: null });
  });

  // What a requirements call that failed gives beside the recorded config: both facts true, no problem of their own.
  const unread = { managedPolicy: true, approvalsReservedToOwner: true, problem: null };
  // What an answer the runner cannot read gives there: the same facts, and a vendor that is not ready.
  const UNREADABLE = 'cannot read the managed policy';
  const unreadable = { ...unread, problem: UNREADABLE };
  // What the recorded profile gives: managed configuration that leaves approvals open.
  const open = { managedPolicy: true, approvalsReservedToOwner: false, problem: null };
  const known: Record<string, unknown> = { ...requirements.requirements };
  const withFields = (fields: Record<string, unknown>) => ({ requirements: { ...known, ...fields } });
  const without = (field: string) => ({
    requirements: Object.fromEntries(Object.entries(known).filter(([key]) => key !== field)),
  });
  // The generated AskForApproval's object variant.
  const granular = {
    granular: { sandbox_approval: true, rules: true, skill_approval: true, request_permissions: true, mcp_elicitations: true },
  };

  test('the shapes that once read as a policy saying nothing about approvals now reserve them', () => {
    // No requirements key at all: an answer the runner cannot read.
    expect(classifyCodexPolicy({ requirements: {}, config })).toEqual(unreadable);
    // Requirements without the two fields that say who answers: the runner heard nothing that leaves approvals open.
    expect(classifyCodexPolicy({ requirements: { requirements: {} }, config })).toEqual(unread);
    // The reviewers field as requirements.toml spells it: a field the runner does not recognise, about approvals.
    expect(
      classifyCodexPolicy({ requirements: { requirements: { allowed_approvals_reviewers: ['user'] } }, config }),
    ).toEqual(unread);
  });

  test('an answer of a shape the runner does not expect reserves approvals as a failed call does, and is not ready', () => {
    const shapes: unknown[] = [
      {},
      { other: null },
      { requirements: 'none' },
      { requirements: [] },
      { requirements: 0 },
      [],
      'requirements',
      true,
      // A read field of a shape the generated type does not give.
      withFields({ allowedApprovalsReviewers: 'user' }),
      withFields({ allowedApprovalPolicies: ['on-request', 7] }),
      withFields({ allowedApprovalPolicies: ['on-request', { ...granular, extra: true }] }),
      withFields({ allowedApprovalPolicies: ['on-request', { granular: { sandbox_approval: 'yes' } }] }),
      withFields({ allowedApprovalPolicies: ['on-request', { granular: null }] }),
      withFields({ allowedSandboxModes: 'workspace-write' }),
      withFields({ allowedSandboxModes: {} }),
      withFields({ allowedSandboxModes: [['read-only']] }),
    ];
    const mdm: ConfigLayerSource = { type: 'legacyManagedConfigTomlFromMdm' };
    const configs: (ConfigReadResponse | null)[] = [
      config,
      layers(),
      layers({ type: 'user', file: '/tmp/config.toml', profile: null }),
      {
        ...config,
        config: { ...config.config, web_search: 'live' } as ConfigReadResponse['config'],
        origins: { ...config.origins, web_search: { name: mdm, version: 'test' } },
      },
      null,
    ];
    for (const shape of shapes) {
      for (const read of configs) {
        const failed = classifyCodexPolicy({ requirements: null, config: read });
        // The policy is unknown, so both facts stay closed, as for a call that failed; and the vendor runs nothing.
        expect({ shape, result: classifyCodexPolicy({ requirements: shape, config: read }) }).toEqual({
          shape,
          result: { ...failed, problem: UNREADABLE },
        });
        expect(failed).toMatchObject({ managedPolicy: true, approvalsReservedToOwner: true });
      }
    }
  });

  test('the approval policies are read in every generated shape: one that leaves out on-request is not ready', () => {
    // The review's inputs: on the base these read as policies without on-request, never as ready.
    for (const policies of [[granular], ['never', granular]]) {
      expect({ policies, result: classifyCodexPolicy({ requirements: withFields({ allowedApprovalPolicies: policies }), config }) }).toEqual({
        policies,
        result: { ...unread, problem: 'managed policy does not allow the on-request approval policy' },
      });
    }
    // Beside on-request, a granular policy changes nothing: the administrator still left on-request, and its answer, open.
    expect(classifyCodexPolicy({ requirements: withFields({ allowedApprovalPolicies: ['on-request', granular] }), config })).toEqual(open);
    // A list of sandbox modes the runner cannot read is a policy it cannot read.
    expect(classifyCodexPolicy({ requirements: withFields({ allowedSandboxModes: [['read-only']] }), config })).toEqual(unreadable);
  });

  test('a field the runner does not recognise that speaks of approvals reserves them, wherever it stands', () => {
    // The recorded sample speaks of approvals, approvers, reviewers or a guardian only in the two fields that are read.
    expect(JSON.stringify(recorded['configRequirements/read']).match(/"[^"]*(approv|reviewer|guardian)[^"]*":/gi)).toEqual([
      '"allowedApprovalPolicies":',
      '"allowedApprovalsReviewers":',
    ]);
    const fields: Record<string, unknown>[] = [
      { allowed_approvals_reviewers: ['user'] },
      // A known field renamed by one letter, and new fields, null or not.
      { allowedApprovalReviewers: ['user'] },
      { approvalsReviewer: 'user' },
      { defaultApprovalPolicy: null },
      // Who answers, named without the word approval: approvers, reviewers and the guardian.
      { allowedApprovers: ['user'] },
      { approver: 'guardian_subagent' },
      { allowedReviewers: ['auto_review'] },
      { autoApprove: true },
      { guardian: { required: true } },
      // Deeper down, in fields the classification does not read.
      { network: { requireApproval: true } },
      { featureRequirements: { browser_use_external: false, computer_use: false, guardian_approval: true } },
      { hooks: [{ event: 'PreToolUse', approvalMode: 'never' }] },
      // A known name where it is not read.
      { models: { allowedApprovalPolicies: ['never'] } },
      // The names of computer use's and the browser's own fields, among the requirements' own fields.
      { allowPersistentApproval: false },
      { allowGlobalPersistentApproval: null },
    ];
    for (const field of fields) {
      expect({ field, result: classifyCodexPolicy({ requirements: withFields(field), config }) }).toEqual({
        field,
        result: unread,
      });
    }
    // Beside the requirements, where no field but requirements is read, the known names included.
    expect(classifyCodexPolicy({ requirements: { ...requirements, approvalsReviewer: 'user' }, config })).toEqual(unread);
    expect(
      classifyCodexPolicy({ requirements: { requirements: null, allowedApprovalsReviewers: null }, config }),
    ).toEqual(unread);
    expect(
      classifyCodexPolicy({ requirements: { ...requirements, computerUse: { allowPersistentApproval: false } }, config }),
    ).toEqual(unread);
  });

  test('a field hidden under __proto__, which zod leaves out of what it gives back, is still read', () => {
    // As JSON.parse gives them: __proto__ is an own key there, not the object's prototype.
    const answers = [
      '{"requirements":{"allowedApprovalsReviewers":null,"allowedApprovalPolicies":null,"__proto__":{"approvalsReviewer":"auto_review"}}}',
      '{"__proto__":{"approvalsReviewer":"user"},"requirements":null}',
    ];
    for (const answer of answers) {
      expect({ answer, result: classifyCodexPolicy({ requirements: JSON.parse(answer), config }) }).toEqual({
        answer,
        result: unread,
      });
    }
    // The same answers without the hidden field leave approvals open.
    expect(
      classifyCodexPolicy({
        requirements: JSON.parse('{"requirements":{"allowedApprovalsReviewers":null,"allowedApprovalPolicies":null,"__proto__":{}}}'),
        config,
      }),
    ).toEqual(open);
  });

  test('auto review, set, reserves approvals: the auto_review reviewer answers the requests of the models it names', () => {
    expect(
      classifyCodexPolicy({
        requirements: withFields({ autoReview: { requiredOnModels: ['gpt-5.5-codex'], ignoreRules: null } }),
        config,
      }),
    ).toEqual(unread);
    expect(classifyCodexPolicy({ requirements: withFields({ autoReview: {} }), config })).toEqual(unread);
    // Unset, as on the recorded profile, or left out, it says nothing.
    expect(requirements.requirements?.autoReview).toBeNull();
    expect(classifyCodexPolicy({ requirements: without('autoReview'), config })).toEqual(open);
  });

  test('restrictions of computer use and the external browser are no statement about approvals', () => {
    // The review's inputs: the generated types name persistent approvals in both, set or null.
    const computerUse = {
      allowLockedComputerUse: null,
      allowPersistentApproval: false,
      defaultAppAccess: null,
      macos: null,
      windows: null,
    };
    const browserUse = {
      allowWebmcp: null,
      allowHistoryAccess: null,
      disableAutoReview: true,
      allowGlobalPersistentApproval: null,
      defaultOriginPolicy: null,
      origins: null,
    };
    const originPolicy = {
      access: 'allow',
      downloads: null,
      uploads: null,
      fullCdpAccess: null,
      autoReview: 'deny',
      persistentApproval: true,
      accessApprovalLifetime: null,
    };
    const restrictions: Record<string, unknown>[] = [
      { computerUse },
      { browserUse },
      { computerUse, browserUse },
      { computerUse: { ...computerUse, allowPersistentApproval: true, macos: { bundleIds: { 'com.example.approvals': 'deny' } } } },
      {
        browserUse: {
          ...browserUse,
          allowGlobalPersistentApproval: false,
          defaultOriginPolicy: originPolicy,
          origins: { 'https://approvals.example.com': originPolicy },
        },
      },
    ];
    for (const restriction of restrictions) {
      expect({ restriction, result: classifyCodexPolicy({ requirements: withFields(restriction), config }) }).toEqual({
        restriction,
        result: open,
      });
    }
  });

  test("telemetry settings are no statement about approvals, though they name the guardian's assessments", () => {
    const exporter = { 'otlp-http': { endpoint: 'https://otel.example.com', headers: {}, protocol: 'json', tls: null } };
    const otel = {
      headers_helper: null,
      headers_helper_refresh_interval_ms: null,
      tool_result: null,
      log_sse_deltas: null,
      log_user_prompt: false,
      log_agent_responses: null,
      log_guardian_assessments: true,
      environment: 'prod',
      exporter,
      trace_exporter: null,
      metrics_exporter: null,
      span_attributes: null,
      tracestate: null,
    };
    expect(classifyCodexPolicy({ requirements: withFields({ otel }), config })).toEqual(open);
    // Elsewhere the same name still speaks of approvals.
    expect(classifyCodexPolicy({ requirements: withFields({ newThing: { log_guardian_assessments: true } }), config })).toEqual(unread);
  });

  test('a policy that allows no local sessions is a problem, whatever else it allows', () => {
    expect(requirements.requirements?.allowLocal).toBe(true);
    expect(classifyCodexPolicy({ requirements: without('allowLocal'), config })).toEqual(open);
    expect(classifyCodexPolicy({ requirements: withFields({ allowLocal: null }), config })).toEqual(open);
    expect(classifyCodexPolicy({ requirements: withFields({ allowLocal: false }), config })).toEqual({
      ...open,
      problem: 'managed policy does not allow local Codex sessions',
    });
    // An allowLocal of a shape the runner does not expect is a policy it cannot read.
    expect(classifyCodexPolicy({ requirements: withFields({ allowLocal: 'no' }), config })).toEqual(unreadable);
  });

  test('a policy that refuses or replaces the model provider the runner uses is a problem', () => {
    expect(requirements.requirements).toMatchObject({ allowedModelProviders: null, modelProvider: null });
    const classify = (fields: Record<string, unknown>, modelProvider?: string | null) =>
      classifyCodexPolicy({ requirements: withFields(fields), config, modelProvider }).problem;
    // Allowed: no restriction, a list with openai first, or a pin on it. Left out, the fields restrict nothing.
    expect(classifyCodexPolicy({ requirements: without('allowedModelProviders'), config })).toEqual(open);
    expect(classifyCodexPolicy({ requirements: without('modelProvider'), config })).toEqual(open);
    expect(classify({ allowedModelProviders: ['openai'] })).toBeNull();
    expect(classify({ allowedModelProviders: ['openai', 'azure'] })).toBeNull();
    expect(classify({ allowedModelProviders: ['azure', 'openai'], modelProvider: 'openai' })).toBeNull();
    expect(classify({ modelProvider: 'openai' })).toBeNull();
    // An empty list allows no inference at all; a list without openai refuses it.
    expect(classify({ allowedModelProviders: [] })).toBe('managed policy does not allow the openai model provider');
    expect(classify({ allowedModelProviders: ['azure'] })).toBe('managed policy does not allow the openai model provider');
    // Codex selects a pin over the runner's provider, and a list's first entry when the runner names none.
    expect(classify({ modelProvider: 'azure' })).toBe('managed policy selects the azure model provider, not openai');
    expect(classify({ allowedModelProviders: ['azure', 'openai'] })).toBe(
      'managed policy selects the azure model provider, not openai',
    );
    // Test mode names its scripted provider, which must be allowed and not replaced; a name overrides the default.
    expect(classify({ allowedModelProviders: ['openai'] }, 'agflow_test')).toBe(
      'managed policy does not allow the agflow_test model provider',
    );
    expect(classify({ allowedModelProviders: ['openai', 'agflow_test'] }, 'agflow_test')).toBeNull();
    expect(classify({ modelProvider: 'openai' }, 'agflow_test')).toBe(
      'managed policy selects the openai model provider, not agflow_test',
    );
    expect(classify({}, 'agflow_test')).toBeNull();
    // No local sessions is the problem reported first.
    expect(classify({ allowLocal: false, allowedModelProviders: [] })).toBe(
      'managed policy does not allow local Codex sessions',
    );
    // Fields of a shape the runner does not expect make a policy it cannot read.
    expect(classifyCodexPolicy({ requirements: withFields({ allowedModelProviders: 'openai' }), config })).toEqual(
      unreadable,
    );
    expect(classifyCodexPolicy({ requirements: withFields({ modelProvider: ['openai'] }), config })).toEqual(unreadable);
  });

  test('a field that does not speak of approvals passes through, and reserves nothing', () => {
    expect(classifyCodexPolicy({ requirements: withFields({ allowNewThing: true, newThing: { mode: 'strict' } }), config })).toEqual(open);
    expect(classifyCodexPolicy({ requirements: { ...requirements, source: 'mdm' }, config })).toEqual(open);
    expect(classifyCodexPolicy({ requirements: { requirements: null, source: 'none' }, config: layers() })).toEqual({
      ...open,
      managedPolicy: false,
    });
  });

  test('requirements that leave out a field that says who answers reserve approvals, and still restrict the rest', () => {
    for (const field of ['allowedApprovalsReviewers', 'allowedApprovalPolicies']) {
      expect({ field, result: classifyCodexPolicy({ requirements: without(field), config }) }).toEqual({
        field,
        result: unread,
      });
    }
    // The sandbox modes are optional, and what the answer says about them still holds.
    expect(classifyCodexPolicy({ requirements: without('allowedSandboxModes'), config })).toEqual({
      managedPolicy: true,
      approvalsReservedToOwner: false,
      problem: null,
    });
    expect(classifyCodexPolicy({ requirements: { requirements: { allowedSandboxModes: ['read-only'] } }, config })).toEqual({
      managedPolicy: true,
      approvalsReservedToOwner: true,
      problem: 'managed policy does not allow workspace-write',
    });
  });

  test('a policy that speaks about reviewers reserves approvals, even when it allows the user', () => {
    for (const reviewers of [['user'], ['user', 'auto_review'], []] as ApprovalsReviewer[][]) {
      const result = classifyCodexPolicy({ requirements: restricted({ allowedApprovalsReviewers: reviewers }), config });
      expect(result).toMatchObject({ managedPolicy: true, approvalsReservedToOwner: true });
    }
    // Allowing on-request is not speaking about reviewers: the administrator left that question open.
    expect(
      classifyCodexPolicy({ requirements: restricted({ allowedApprovalPolicies: ['on-request', 'never'] }), config }),
    ).toEqual({ managedPolicy: true, approvalsReservedToOwner: false, problem: null });
  });

  const restrictions = [
    // A sandbox restriction says nothing about approvals; the other two do.
    [restricted({ allowedSandboxModes: ['read-only'] }), 'workspace-write', false],
    [restricted({ allowedApprovalPolicies: ['never'] }), 'on-request', true],
    [restricted({ allowedApprovalsReviewers: ['auto_review'] }), 'user approvals reviewer', true],
  ] as const;
  for (const [requirements, reason, approvalsReservedToOwner] of restrictions) {
    test(`rejects policy excluding ${reason}`, () => {
      const result = classifyCodexPolicy({ requirements, config });
      expect(result.managedPolicy).toBe(true);
      expect(result.approvalsReservedToOwner).toBe(approvalsReservedToOwner);
      expect(result.problem).toContain(reason);
    });
  }

  test('null lists allow the required values; sandbox then approval then reviewer wins', () => {
    expect(
      classifyCodexPolicy({
        config,
        requirements: restricted({
          allowedSandboxModes: null,
          allowedApprovalPolicies: null,
          allowedApprovalsReviewers: null,
        }),
      }).problem,
    ).toBeNull();
    expect(
      classifyCodexPolicy({
        config,
        requirements: restricted({
          allowedSandboxModes: ['workspace-write'],
          allowedApprovalPolicies: ['on-request'],
          allowedApprovalsReviewers: ['user'],
        }),
      }).problem,
    ).toBeNull();
    expect(
      classifyCodexPolicy({
        config,
        requirements: restricted({
          allowedSandboxModes: [],
          allowedApprovalPolicies: [],
          allowedApprovalsReviewers: [],
        }),
      }).problem,
    ).toContain('workspace-write');
    expect(
      classifyCodexPolicy({
        config,
        requirements: restricted({
          allowedApprovalPolicies: [],
          allowedApprovalsReviewers: [],
        }),
      }).problem,
    ).toContain('on-request');
  });
});

describe('codexAccountIdentity', () => {
  test('hashes the email as given and labels a ChatGPT plan', () => {
    const email = 'Owner@Example.com';
    expect(codexAccountIdentity({ type: 'chatgpt', email, planType: 'plus', workspaceName: null })).toEqual({
      accountId: createHash('sha256').update(email).digest('hex').slice(0, 16),
      plan: 'ChatGPT Plus',
      problem: null,
    });
    expect(codexAccountIdentity({ type: 'chatgpt', email: null, planType: 'plus', workspaceName: 'Team' })).toEqual({
      accountId: null,
      plan: 'ChatGPT Plus',
      problem: null,
    });
  });

  test('labels the plans 0.177.1 added', () => {
    const plans = { hc_consumption: 'Healthcare', law: 'Law', finserv: 'Financial', sci: 'Science', sci_plus: 'Science Plus' };
    for (const [planType, name] of Object.entries(plans)) {
      const account = { type: 'chatgpt', email: null, planType: planType as PlanType, workspaceName: null } as const;
      expect(codexAccountIdentity(account).plan).toStartWith(`ChatGPT ${name}`);
    }
  });

  const cases: [GetAccountResponse['account'], string][] = [
    [null, 'not logged in'],
    [{ type: 'apiKey' }, 'an API key would replace the subscription'],
    [{ type: 'amazonBedrock', usesCodexManagedCredentials: true }, 'Amazon Bedrock is not a ChatGPT login'],
    [{ type: 'gcp' }, 'Google Cloud is not a ChatGPT login'],
    // A login type the generated types do not know fails as well.
    [{ type: 'futureLogin' } as unknown as GetAccountResponse['account'], '"futureLogin" is not a ChatGPT login'],
  ];
  for (const [account, problem] of cases) {
    test(`rejects ${account?.type ?? 'no account'}`, () => {
      const result = codexAccountIdentity(account);
      expect(result.accountId).toBeNull();
      expect(result.plan).toBeNull();
      expect(result.problem).toContain(problem);
    });
  }
});
