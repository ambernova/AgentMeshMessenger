import { existsSync, readFileSync } from "node:fs";
import type { PolicyConfig, PolicyResult, PolicyViolation } from "./types.js";

export const DEFAULT_MAX_BODY_BYTES = 65536;

export interface PolicyEvaluationInput {
  from_project: string;
  to_project: string;
  topic: string;
  body: string;
}

export interface LoadedPolicy {
  config: PolicyConfig | null;
  loadError: string | null;
}

export function loadPolicy(policyPath: string): LoadedPolicy {
  if (!existsSync(policyPath)) {
    return {
      config: { max_body_bytes: DEFAULT_MAX_BODY_BYTES },
      loadError: null,
    };
  }
  try {
    const raw = readFileSync(policyPath, "utf8");
    const parsed = JSON.parse(raw) as PolicyConfig;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        config: null,
        loadError: "Policy file must contain a JSON object.",
      };
    }
    return { config: parsed, loadError: null };
  } catch (err) {
    return {
      config: null,
      loadError: err instanceof Error ? err.message : "Failed to parse policy.json",
    };
  }
}

function matchesProject(pattern: string, project: string): boolean {
  if (pattern === "*") return true;
  return pattern.toLowerCase() === project.toLowerCase();
}

export function evaluatePolicy(
  input: PolicyEvaluationInput,
  loaded: LoadedPolicy,
): PolicyResult {
  // Fail-closed if a configured policy.json cannot be loaded/parsed
  if (loaded.loadError || !loaded.config) {
    return {
      allowed: false,
      requires_owner_approval: false,
      ask_reason: null,
      violations: [
        {
          rule_id: "policy-load-error",
          category: "POLICY_CONFIG_ERROR",
          reason: "Content policy configuration could not be parsed; failing closed.",
        },
      ],
    };
  }

  const policy = loaded.config;
  const violations: PolicyViolation[] = [];
  let requiresOwnerApproval = false;
  let askReason: string | null = null;

  // 1. Payload size check
  const maxBytes =
    typeof policy.max_body_bytes === "number" && policy.max_body_bytes > 0
      ? policy.max_body_bytes
      : DEFAULT_MAX_BODY_BYTES;
  const bodyBytes = Buffer.byteLength(input.body, "utf8");
  if (bodyBytes > maxBytes) {
    violations.push({
      rule_id: "max-body-bytes",
      category: "MAX_BODY_BYTES",
      reason: `Message body exceeds maximum allowed size (${bodyBytes} > ${maxBytes} bytes).`,
    });
  }

  // 2. Route rules: blocked_routes (deny), route_policies (ordered allow/ask/deny),
  //    ask_routes (hold for owner approval), and optional allowed_routes allowlist
  if (Array.isArray(policy.blocked_routes)) {
    for (let i = 0; i < policy.blocked_routes.length; i++) {
      const rule = policy.blocked_routes[i];
      if (!rule) continue;
      if (
        matchesProject(rule.from, input.from_project) &&
        matchesProject(rule.to, input.to_project)
      ) {
        violations.push({
          rule_id: `blocked-route-${i + 1}`,
          category: "ROUTE_BLOCKED",
          reason:
            rule.reason ??
            `Route from '${input.from_project}' to '${input.to_project}' is blocked by policy.`,
        });
      }
    }
  }

  if (Array.isArray(policy.route_policies)) {
    for (let i = 0; i < policy.route_policies.length; i++) {
      const rule = policy.route_policies[i];
      if (!rule) continue;
      if (
        matchesProject(rule.from, input.from_project) &&
        matchesProject(rule.to, input.to_project)
      ) {
        if (rule.action === "deny") {
          violations.push({
            rule_id: `route-policy-${i + 1}`,
            category: "ROUTE_BLOCKED",
            reason:
              rule.reason ??
              `Route from '${input.from_project}' to '${input.to_project}' is denied by route_policies.`,
          });
        } else if (rule.action === "ask") {
          requiresOwnerApproval = true;
          askReason =
            rule.reason ??
            `ROUTE_ASK_POLICY:${input.from_project}->${input.to_project}`;
        }
        // First matching ordered route_policy wins
        break;
      }
    }
  }

  if (Array.isArray(policy.ask_routes)) {
    for (const rule of policy.ask_routes) {
      if (!rule) continue;
      if (
        matchesProject(rule.from, input.from_project) &&
        matchesProject(rule.to, input.to_project)
      ) {
        requiresOwnerApproval = true;
        askReason =
          askReason ??
          rule.reason ??
          `ROUTE_ASK_POLICY:${input.from_project}->${input.to_project}`;
        break;
      }
    }
  }

  if (Array.isArray(policy.allowed_routes) && policy.allowed_routes.length > 0) {
    const isAllowed = policy.allowed_routes.some(
      (rule) =>
        matchesProject(rule.from, input.from_project) &&
        matchesProject(rule.to, input.to_project),
    );
    if (!isAllowed) {
      violations.push({
        rule_id: "allowed-routes",
        category: "ROUTE_NOT_ALLOWED",
        reason: `Route from '${input.from_project}' to '${input.to_project}' is not in allowed_routes.`,
      });
    }
  }

  const combinedText = `${input.topic}\n${input.body}`;
  const combinedLower = combinedText.toLowerCase();

  // 3. Blocked path prefixes
  if (Array.isArray(policy.blocked_path_prefixes)) {
    for (let i = 0; i < policy.blocked_path_prefixes.length; i++) {
      const entry = policy.blocked_path_prefixes[i];
      if (!entry) continue;
      const prefix = typeof entry === "string" ? entry : entry.prefix;
      if (!prefix) continue;
      const ruleId = typeof entry === "string" ? `blocked-path-${i + 1}` : entry.id ?? `blocked-path-${i + 1}`;
      const category = typeof entry === "string" ? "BLOCKED_PATH_PREFIX" : entry.category ?? "BLOCKED_PATH_PREFIX";
      const reason =
        typeof entry === "string"
          ? "Message references a restricted path prefix."
          : entry.reason ?? "Message references a restricted path prefix.";

      if (combinedText.includes(prefix)) {
        violations.push({ rule_id: ruleId, category, reason });
      }
    }
  }

  // 4. Blocked literal substrings (never echo the matched literal!)
  if (Array.isArray(policy.blocked_literals)) {
    for (let i = 0; i < policy.blocked_literals.length; i++) {
      const entry = policy.blocked_literals[i];
      if (!entry) continue;
      const value = typeof entry === "string" ? entry : entry.value;
      if (!value) continue;
      const caseSensitive = typeof entry === "string" ? false : Boolean(entry.case_sensitive);
      const ruleId = typeof entry === "string" ? `blocked-literal-${i + 1}` : entry.id ?? `blocked-literal-${i + 1}`;
      const category = typeof entry === "string" ? "BLOCKED_LITERAL" : entry.category ?? "BLOCKED_LITERAL";
      const reason =
        typeof entry === "string"
          ? "Message matched a restricted literal policy rule."
          : entry.reason ?? "Message matched a restricted literal policy rule.";

      const matched = caseSensitive
        ? combinedText.includes(value)
        : combinedLower.includes(value.toLowerCase());
      if (matched) {
        violations.push({ rule_id: ruleId, category, reason });
      }
    }
  }

  // 5. Blocked regex patterns (fail-closed on invalid regex)
  if (Array.isArray(policy.blocked_patterns)) {
    for (let i = 0; i < policy.blocked_patterns.length; i++) {
      const rule = policy.blocked_patterns[i];
      if (!rule || !rule.pattern) continue;
      const ruleId = rule.id || `blocked-pattern-${i + 1}`;
      const category = rule.category || "BLOCKED_PATTERN";
      try {
        const regex = new RegExp(rule.pattern, rule.flags ?? "i");
        if (regex.test(combinedText)) {
          violations.push({
            rule_id: ruleId,
            category,
            reason: rule.reason ?? `Message matched restricted content rule '${ruleId}'.`,
          });
        }
      } catch {
        violations.push({
          rule_id: ruleId,
          category: "POLICY_CONFIG_ERROR",
          reason: `Invalid regex in policy rule '${ruleId}'; failing closed.`,
        });
      }
    }
  }

  return {
    allowed: violations.length === 0,
    requires_owner_approval: violations.length === 0 && requiresOwnerApproval,
    ask_reason: violations.length === 0 && requiresOwnerApproval ? askReason : null,
    violations,
  };
}
