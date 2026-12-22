// The two tools the refresh-models skill uses: one reads what the plugin holds,
// one stores what Anthropic's own pages say (checked by facts.ts).

import { DESCRIPTION_CHARS, OFFICIAL_HOSTS, TEMPLATE_CHARS } from './facts'

export const SHOW_FACTS_DESCRIPTION =
  'Read the model facts jev-router holds: the models Claude Code lists and the ones seen answering, which have a price and which do not, the stored prices, tier and effort descriptions and the question template, each with its source and date, and what the person set themself. Run it first when refreshing; it reads nothing from the web.'

export const SHOW_FACTS_SCHEMA = { type: 'object', properties: {}, additionalProperties: false }

export const MODEL_FACTS_DESCRIPTION =
  `Store model facts you read on Anthropic's own pages (${OFFICIAL_HOSTS.join(', ')}). Prices are USD per million tokens. Everything is validated first and one error stores nothing; values the person set themself are never overwritten; the previous version is kept for /jev-model facts rollback. Tier descriptions must say what a tier can do, never what it is reserved for. Returns a diff to show the person.`

const price = {
  type: 'object',
  properties: {
    input: { type: 'number', exclusiveMinimum: 0, description: 'As the official page states it.' },
    output: { type: 'number', exclusiveMinimum: 0 },
    cache_read: { type: 'number', exclusiveMinimum: 0, description: 'The cache hit price as the page states it; the share of input differs by model.' },
    cache_write_5m: { type: 'number', description: 'As the page states it; 1.25 x input when absent.' },
    cache_write_1h: { type: 'number', description: 'As the page states it; 2 x input when absent.' },
  },
  required: ['input', 'output', 'cache_read'],
}

export const MODEL_FACTS_SCHEMA = {
  type: 'object',
  properties: {
    source: { type: 'string', description: `The https page the facts came from, on ${OFFICIAL_HOSTS.join(', ')} or a subdomain.` },
    prices: {
      type: 'object',
      description: 'Standard API prices by model id, for example claude-sonnet-5-5. above_100k holds a second rate when the model has one for contexts over 100k tokens.',
      additionalProperties: { ...price, properties: { ...price.properties, above_100k: price } },
    },
    tiers: { type: 'object', description: `What each tier can do, by family (haiku, sonnet, opus, fable): at most ${DESCRIPTION_CHARS} characters.`, additionalProperties: { type: 'string', maxLength: DESCRIPTION_CHARS } },
    efforts: { type: 'object', description: `What each effort level gives (low, medium, high, xhigh, max): at most ${DESCRIPTION_CHARS} characters. Stored as documented, unverified.`, additionalProperties: { type: 'string', maxLength: DESCRIPTION_CHARS } },
    feasible_template: { type: 'string', maxLength: TEMPLATE_CHARS, description: 'The feasibility question sent to Jev. Only {family}, {effort}, {description} and {effortDescription} may appear in braces; {description} and {effortDescription} are required.' },
    effort_support: { type: 'object', description: 'Effort levels documented for a model id; documented, unverified, shown only.', additionalProperties: { type: 'array', items: { type: 'string' } } },
  },
  required: ['source'],
}
