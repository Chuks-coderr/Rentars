'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

/**
 * Participant-safe dispute timeline (#1175).
 *
 * Shows either booking party the documented dispute outcome and the state of
 * any follow-up payment action, explicitly distinguishing a recorded decision
 * from a verified settlement. The backend never includes reviewer identity,
 * internal reasoning, or evidence content in this payload.
 */

type TimelineStatus =
  | 'opened'
  | 'under_review'
  | 'decision_recorded'
  | 'settled'
  | 'settlement_failed';

interface TimelineEvent {
  kind:
    | 'dispute_opened'
    | 'under_review'
    | 'decision_recorded'
    | 'financial_action_pending'
    | 'financial_action_completed'
    | 'financial_action_failed';
  at: string;
  message: string;
  financial_action?: 'refund_tenant' | 'release_to_host';
  financial_state?: 'pending' | 'completed' | 'failed';
}

interface DisputeTimelineResponse {
  booking_id: string;
  status: TimelineStatus;
  settlement_completed: boolean;
  settlement_pending: boolean;
  settlement_failed: boolean;
  events: TimelineEvent[];
}

const STATUS_LABELS: Record<TimelineStatus, string> = {
  opened: 'Dispute opened',
  under_review: 'Under review',
  decision_recorded: 'Decision recorded',
  settled: 'Settled',
  settlement_failed: 'Settlement failed',
};

function eventIcon(event: TimelineEvent) {
  switch (event.kind) {
    case 'dispute_opened':
      return <Clock size={14} aria-hidden="true" />;
    case 'decision_recorded':
      return <CheckCircle2 size={14} aria-hidden="true" />;
    case 'financial_action_completed':
      return <CheckCircle2 size={14} aria-hidden="true" />;
    case 'financial_action_failed':
      return <XCircle size={14} aria-hidden="true" />;
    default:
      return <Clock size={14} aria-hidden="true" />;
  }
}

export default function DisputeTimelineCard({ bookingId }: { bookingId: string }) {
  const [timeline, setTimeline] = useState<DisputeTimelineResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bookingId) return;

    let cancelled = false;
    setLoading(true);
    setError(null);

    const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;

    fetch(`${API_BASE}/api/v1/bookings/${encodeURIComponent(bookingId)}/dispute/timeline`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (response) => {
        if (response.status === 404 || response.status === 403) {
          // No dispute on this booking, or not a participant: render nothing.
          return null;
        }
        if (!response.ok) throw new Error('Failed to load the dispute timeline');
        return (await response.json()) as DisputeTimelineResponse;
      })
      .then((data: DisputeTimelineResponse | null) => {
        if (cancelled) return;
        setTimeline(data);
        if (!data) setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setTimeline(null);
        setError(err instanceof Error ? err.message : 'Failed to load the dispute timeline');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [bookingId]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-gray-500" role="status">
        <Loader2 size={13} className="animate-spin" aria-hidden="true" />
        Loading dispute status…
      </div>
    );
  }

  if (error) {
    return (
      <p role="alert" className="text-xs text-red-600">
        {error}
      </p>
    );
  }

  if (!timeline || timeline.events.length === 0) return null;

  return (
    <section
      aria-label="Dispute timeline"
      className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
          Dispute status
        </h3>
        <span
          className={`text-xs font-medium px-2 py-0.5 rounded-full ${
            timeline.settlement_completed
              ? 'bg-green-100 text-green-800'
              : timeline.settlement_failed
                ? 'bg-red-100 text-red-800'
                : 'bg-amber-100 text-amber-800'
          }`}
        >
          {STATUS_LABELS[timeline.status] ?? timeline.status}
        </span>
      </div>

      {timeline.settlement_pending && (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
          A resolution decision has been recorded. The related payment is still
          being processed, so this dispute is not fully settled yet.
        </p>
      )}
      {timeline.settlement_failed && (
        <p className="mt-2 text-xs text-red-700 dark:text-red-300 flex items-start gap-1.5">
          <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          The related payment could not be completed. Our team has been notified
          and will follow up.
        </p>
      )}

      <ol className="mt-3 space-y-2">
        {timeline.events.map((event, index) => (
          <li
            key={`${event.kind}-${event.at}-${index}`}
            className="flex items-start gap-2 text-xs text-gray-700 dark:text-gray-300"
          >
            <span className="mt-0.5 text-gray-400">{eventIcon(event)}</span>
            <span className="flex-1">{event.message}</span>
            <time className="text-gray-400" dateTime={event.at}>
              {new Date(event.at).toLocaleString()}
            </time>
          </li>
        ))}
      </ol>
    </section>
  );
}
