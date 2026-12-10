export const ROUTING_GUIDANCE = {
  muse: 'Reasoning, writing, drafting, research summaries, and advice. Use when the deliverable is text the user will read. Cannot buy, book, call, search live job boards, or monitor anything. Opens in Muse; result does not return to Switchboard.',
  grokbot:
    'Fast answers, brainstorming, and a second opinion on a question. Same limits as Muse: no purchases, no bookings, no monitoring, no tool calls. Note: this card points to grok.com — it is not the user\'s own Grokbot bots, which have no API or MCP and cannot be called by Switchboard.',
  fo: 'Real-world errands: buys things, books, calls businesses, and emails on the user\'s behalf. Always ask for approval before spending money. First choice for any subtask that changes something outside Switchboard. Blocked today only on authentication: Switchboard\'s Discover step requires a Bearer token from the user\'s Wajo account.',
  jobs: 'Searches job listings and ranks them against a resume. Does not apply, does not contact employers.',
  news: 'Searches news and RSS feeds and summarizes what is new. One-off unless paired with a Switchboard monitor.',
  purchase: 'Places orders and makes purchases. Requires approval before spending. Never exceeds a stated price cap.',
} as const;
