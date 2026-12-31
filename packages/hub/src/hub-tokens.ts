/** The credentials only the Hub may hold. */
const hubTokens = new Set(['HUB_GITHUB_TOKEN', 'HUB_MONDAY_TOKEN', 'HUB_ADO_TOKEN']);

/** An environment for a process the Hub starts, without the Hub's own tokens. Windows ignores case in names, so this does too. */
export function withoutHubTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !hubTokens.has(name.toUpperCase())));
}
