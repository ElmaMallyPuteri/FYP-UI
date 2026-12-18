import type { Request, Response } from 'express';
import { z } from 'zod';

const signal = z.enum(['yawn', 'eyeClosure', 'headNod', 'headTilt', 'mouthCover']);
const sessionInput = z.object({
  durationMs: z.number().finite().positive().max(86_400_000),
  observations: z.array(z.object({
    signal,
    startMs: z.number().finite().nonnegative(),
    endMs: z.number().finite().positive(),
  })).max(500),
}).refine(s => s.observations.every(e => e.endMs > e.startMs && e.endMs <= s.durationMs),
  'Events must fall within the session.');

const reportSchema = z.object({
  summary: z.string(),
  patterns: z.array(z.string()),
  possibleExplanations: z.array(z.string()),
  limitations: z.string(),
});

// Only aggregate event statistics are sent to the model.
function evidence(session: z.infer<typeof sessionInput>) {
  const counts = new Map<string, number>();
  const overlaps = new Map<string, number>();
  for (const event of session.observations) {
    counts.set(event.signal, (counts.get(event.signal) || 0) + 1);
  }
  for (let i = 0; i < session.observations.length; i++) {
    for (let j = i + 1; j < session.observations.length; j++) {
      const a = session.observations[i];
      const b = session.observations[j];
      if (a.signal === b.signal || Math.min(a.endMs, b.endMs) <= Math.max(a.startMs, b.startMs)) continue;
      const pair = [a.signal, b.signal].sort().join(' + ');
      overlaps.set(pair, (overlaps.get(pair) || 0) + 1);
    }
  }
  const boundaries = session.observations.flatMap((event, index) => [
    { time: event.startMs, index, entering: true },
    { time: event.endMs, index, entering: false },
  ]).sort((a, b) => a.time - b.time);
  const active = new Set<number>();
  const matchedYawns = new Set<number>();
  let previous = 0;
  for (const boundary of boundaries) {
    if (boundary.time > previous) {
      const activeSignals = new Set([...active].map(i => session.observations[i].signal));
      if (activeSignals.has('yawn') && activeSignals.has('mouthCover') && activeSignals.has('eyeClosure')) {
        for (const i of active) if (session.observations[i].signal === 'yawn') matchedYawns.add(i);
      }
    }
    if (boundary.entering) active.add(boundary.index); else active.delete(boundary.index);
    previous = boundary.time;
  }
  return {
    durationMinutes: session.durationMs / 60000,
    events: [...counts].map(([name, count]) => ({ name, count, perMinute: count * 60000 / session.durationMs })),
    overlappingEventPairs: [...overlaps].map(([pair, count]) => ({ pair, count })),
    yawnsWithSimultaneousMouthCoverAndEyeClosure: matchedYawns.size,
  };
}

export async function generateReportSummary(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: { message: 'Sign in to generate a report.' } });
    return;
  }
  const parsed = sessionInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid session observations.' } });
    return;
  }
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    res.status(503).json({ error: { message: 'AI summaries are unavailable until OPENAI_API_KEY is configured on the server.' } });
    return;
  }
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify({
        model: process.env.OPENAI_REPORT_MODEL || 'gpt-5.4-mini',
        store: false,
        max_output_tokens: 1200,
        input: [
          { role: 'system', content: 'Summarize driver session event statistics in plain language. Describe observed counts and overlapping events accurately. Overlap means time intervals intersect, not that one action caused another. Only mention mouth covering when mouthCover is present. Possible explanations must be tentative and clearly separated from observations. Never diagnose fatigue, infer a medical condition, or claim a cause is known. State the limitations of event data. Keep each section concise.' },
          { role: 'user', content: JSON.stringify(evidence(parsed.data)) },
        ],
        text: { format: {
          type: 'json_schema', name: 'driver_session_report', strict: true,
          schema: {
            type: 'object', additionalProperties: false,
            properties: {
              summary: { type: 'string' },
              patterns: { type: 'array', items: { type: 'string' } },
              possibleExplanations: { type: 'array', items: { type: 'string' } },
              limitations: { type: 'string' },
            },
            required: ['summary', 'patterns', 'possibleExplanations', 'limitations'],
          },
        } },
      }),
    });
    if (!response.ok) throw new Error('Provider request failed');
    const result = await response.json() as { status?: string; output?: { type: string; content?: { type: string; text?: string }[] }[] };
    const text = result.output?.filter(item => item.type === 'message')
      .flatMap(item => item.content || []).find(part => part.type === 'output_text')?.text;
    if (result.status !== 'completed' || !text) throw new Error('Incomplete provider response');
    const report = reportSchema.parse(JSON.parse(text));
    res.json(report);
  } catch {
    res.status(502).json({ error: { message: 'The AI summary could not be generated. Please try again.' } });
  }
}
