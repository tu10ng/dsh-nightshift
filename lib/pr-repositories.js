export const repositories = ['vLLM', 'vLLM-Ascend']
export const defaults = ['vllm-data-comm/vllm', 'vllm-data-comm/vllm-ascend']
export const pulls = repo => `https://github.com/${repo}/pulls`
export const validRepo = repo => typeof repo === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo)
export const validPair = repos => Array.isArray(repos) && repos.length === 2 && repos.every(validRepo) && repos[0].toLowerCase() !== repos[1].toLowerCase()
export function repoOf(value) {
  const repo = value.trim().match(/^https:\/\/github\.com\/([^/]+\/[^/]+)(?:\/pulls)?\/?$/i)?.[1]
  return validRepo(repo) ? repo : null
}
