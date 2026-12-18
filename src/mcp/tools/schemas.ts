import { z } from 'zod';

// Output schemas of the three context tools. They are versioned by `schemaVersion`: within a version fields are only added.
// Every token figure is an estimate; `tokens.estimate` is always true and `tokens.tokenizer` always null.

export const tokensSchema = z.object({
  estimate: z.literal(true),
  method: z.string(),
  tokenizer: z.null(),
  originalTokens: z.number(),
  scopeTokens: z.number(),
  selectedTokens: z.number(),
  compressedTokens: z.number(),
  duplicateTokensRemoved: z.number(),
  trimmedTokens: z.number(),
  omittedTokens: z.number(),
  finalTokens: z.number(),
  savedTokens: z.number(),
  percentReduction: z.number(),
  budgetTokens: z.number().nullable(),
  budgetUtilizationPercent: z.number().nullable(),
  overBudget: z.boolean(),
});

export const indexSchema = z.object({
  complete: z.boolean(),
  indexedFiles: z.number(),
  eligibleFiles: z.number(),
  unindexedFiles: z.number(),
  stoppedBecause: z.string().optional(),
  filesWithParseProblems: z.number(),
});

const callerSchema = z.object({ file: z.string(), symbols: z.array(z.string()) });
const dupRef = z.object({ file: z.string(), name: z.string(), line: z.number(), match: z.enum(['identical-body', 'same-name-same-structure']) });
const statusSchema = z.enum(['strong', 'weak', 'related', 'none', 'no-query']);

// The workspace maturity profile that shaped the guidance. `detected` is what automatic classification says; `profile` is the one in force.
export const maturitySchema = z.object({
  profile: z.enum(['bootstrap', 'growth', 'established']),
  mode: z.enum(['auto', 'override']),
  confidence: z.enum(['high', 'medium', 'low']),
  detected: z.enum(['bootstrap', 'growth', 'established']),
  score: z.number(),
  reasons: z.array(z.string()),
  limitations: z.array(z.string()),
  warnings: z.array(z.string()),
});

export const contextOutput = {
  maturity: maturitySchema.optional(),
  schemaVersion: z.literal(1),
  query: z.string().nullable(),
  status: statusSchema,
  confident: z.boolean(),
  selected: z.array(
    z.object({
      name: z.string(), file: z.string(), line: z.number(), signature: z.string(), exported: z.boolean(), strength: z.enum(['strong', 'weak']),
      matchedIn: z.array(z.string()), score: z.number(), reasons: z.array(z.string()), doc: z.string().optional(), rules: z.array(z.string()),
      callerCount: z.number(), callers: z.array(callerSchema), duplicates: z.array(dupRef),
    }),
  ),
  dependencies: z.array(
    z.object({
      kind: z.enum(['type', 'helper']), name: z.string(), file: z.string(), line: z.number(), signature: z.string(), exported: z.boolean(),
      requiredBy: z.string(), reason: z.string(), depth: z.number(), doc: z.string().optional(), rules: z.array(z.string()),
    }),
  ),
  callers: z.array(z.object({ of: z.string(), file: z.string(), symbols: z.array(z.string()) })),
  files: z.object({ inScope: z.number(), listedWithSignatures: z.number(), listedAsNames: z.number(), omitted: z.number() }),
  omissions: z.object({
    filesOmittedForBudget: z.number(), filePaths: z.array(z.string()), exportsCutFromListedFiles: z.number(), candidatesNotShown: z.number(),
    dependencies: z.object({ overBudget: z.number(), depthLimit: z.number(), perRootCap: z.number(), alreadyIncluded: z.number(), callers: z.number() }),
    unresolvedReferences: z.array(z.object({ name: z.string(), usedBy: z.string(), reason: z.enum(['external-package', 'not-in-index']), source: z.string().optional() })),
  }),
  compression: z.object({
    duplicatesSuppressed: z.array(z.object({ kept: z.object({ file: z.string(), name: z.string(), line: z.number() }), suppressed: z.array(dupRef) })),
    repeatedRepresentationsRemoved: z.number(), barrelModulesCollapsed: z.number(), exportsTrimmedToNames: z.number(), docCommentsNotShown: z.number(),
    rulesShown: z.number(), rulesNotShownBecauseSymbolOmitted: z.number(), sourceFilesModified: z.literal(0),
  }),
  tokens: tokensSchema,
  index: indexSchema,
  redactions: z.number(),
  warnings: z.array(z.string()),
};

const planItem = z.object({
  name: z.string(), file: z.string(), line: z.number(), signature: z.string(), exported: z.boolean(), strength: z.enum(['strong', 'weak']),
  reasons: z.array(z.string()), doc: z.string().optional(), rules: z.array(z.string()), callerCount: z.number(), callers: z.array(z.string()),
});

export const optimizeOutput = {
  maturity: maturitySchema.nullable().optional(),
  schemaVersion: z.literal(1),
  // The developer's request exactly as given (secrets masked), and the prompt built from it.
  originalRequest: z.string(),
  refinedPrompt: z.string(),
  mode: z.enum(['used', 'dry-run', 'local', 'unavailable']),
  externalModelUsed: z.boolean(),
  noConfidentMatch: z.boolean(),
  criteria: z.number(),
  plan: z
    .object({
      reuse: z.array(planItem),
      possible: z.array(planItem),
      types: z.array(z.object({ name: z.string(), file: z.string(), line: z.number(), signature: z.string(), reason: z.string() })),
      filesLikelyToChange: z.array(z.object({ path: z.string(), why: z.string() })),
      offLimits: z.array(z.object({ path: z.string(), why: z.string() })).optional(),
      packages: z.array(z.object({ name: z.string(), importedBy: z.string() })),
      internalHelpers: z.array(z.object({ name: z.string(), file: z.string() })),
      conventions: z.array(z.string()),
      architecture: z.array(z.string()),
      rules: z.array(z.object({ symbol: z.string(), file: z.string(), text: z.string() })),
      existingTests: z.array(z.object({ file: z.string(), tests: z.array(z.string()) })),
      notFound: z.array(z.string()),
      ambiguity: z.object({ ambiguous: z.boolean(), between: z.array(z.string()) }),
      filesRead: z.array(z.string()),
    })
    .nullable(),
  tokens: tokensSchema,
  index: indexSchema,
  redactions: z.number(),
  warnings: z.array(z.string()),
};

export const findOutput = {
  schemaVersion: z.literal(1),
  query: z.string(),
  confident: z.boolean(),
  status: z.enum(['strong', 'weak', 'related', 'none']),
  candidates: z.array(
    z.object({
      name: z.string(), file: z.string(), line: z.number(), signature: z.string(), exported: z.boolean(), strength: z.enum(['strong', 'weak']),
      matchedIn: z.array(z.string()), description: z.string().optional(), score: z.number(), reasons: z.array(z.string()), rules: z.array(z.string()),
      callerCount: z.number(), callers: z.array(callerSchema),
      dependsOn: z.array(z.object({ kind: z.enum(['type', 'helper']), name: z.string(), file: z.string(), line: z.number(), signature: z.string() })),
    }),
  ),
  omitted: z.number(),
  related: z.array(z.string()),
  ambiguity: z.object({ ambiguous: z.boolean(), between: z.array(z.string()) }),
  notFound: z.array(z.string()),
  index: indexSchema,
  warnings: z.array(z.string()),
  tokens: tokensSchema,
};
