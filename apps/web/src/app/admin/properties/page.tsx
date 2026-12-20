'use client';

import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

interface AdminProperty {
  id: string;
  title: string;
  status: string;
  moderation_state?: string;
  /** Optimistic-concurrency token; bulk changes must echo the version they reviewed. */
  version?: number;
  updated_at?: string;
  owner_id: string;
  price_per_night: number;
  created_at: string;
}

interface ConfirmAction {
  propertyId: string;
  action: 'suspend' | 'activate';
}

type BulkAction = 'approve' | 'reject';

interface BulkResultItem {
  id: string;
  success: boolean;
  error?: string;
  code?: string;
}

interface BulkResponse {
  data?: BulkResultItem[];
}

/** Values of properties.moderation_state (see the moderation queue filter). */
const MODERATION_STATES = [
  { value: 'visible', label: 'Visible' },
  { value: 'hidden', label: 'Hidden' },
] as const;

export default function AdminPropertiesPage() {
  const [properties, setProperties] = useState<AdminProperty[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false);
  const [pendingBulkAction, setPendingBulkAction] = useState<BulkAction | null>(null);
  const reasonInputRef = useRef<HTMLInputElement | null>(null);
  const bulkErrorRef = useRef<HTMLParagraphElement | null>(null);
  const bulkResultsRef = useRef<HTMLDivElement | null>(null);
  const confirmErrorRef = useRef<HTMLParagraphElement | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [moderationFilter, setModerationFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Record<string, number | undefined>>({});
  const [reason, setReason] = useState('');
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkResults, setBulkResults] = useState<BulkResultItem[] | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);

  const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;

  const fetchProperties = (status?: string, moderationState?: string, searchTerm?: string) => {
    setLoading(true);
    setError(null);
    // The moderation queue returns moderation_state and version for every row.
    const url = new URL(`${API_URL}/api/v1/admin/properties/moderation-queue`);
    if (status && status !== 'all') url.searchParams.set('status', status);
    if (moderationState && moderationState !== 'all') {
      url.searchParams.set('moderation_state', moderationState);
    }
    if (searchTerm && searchTerm.trim()) url.searchParams.set('search', searchTerm.trim());
    fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => r.json())
      .then((json) => {
        setProperties(json.data ?? []);
        setSelected({});
      })
      .catch(() => setError('Failed to load properties'))
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchProperties(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const applyFilters = () => {
    fetchProperties(statusFilter, moderationFilter, search);
  };

  const toggleSelected = (p: AdminProperty) => {
    setSelected((prev) => {
      const next = { ...prev };
      if (next[p.id]) {
        delete next[p.id];
      } else {
        next[p.id] = p.version;
      }
      return next;
    });
  };

  const selectedIds = Object.keys(selected);
  const allSelected = properties.length > 0 && selectedIds.length === properties.length;

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelected({});
      return;
    }
    const next: Record<string, number | undefined> = {};
    properties.forEach((p) => { next[p.id] = p.version; });
    setSelected(next);
  };

  const openBulkDialog = (action: BulkAction) => {
    setPendingBulkAction(action);
    setBulkError(null);
    setBulkResults(null);
    setBulkDialogOpen(true);
  };

  const handleBulkAction = async (action: BulkAction) => {
    setBulkError(null);
    setBulkResults(null);
    if (selectedIds.length === 0) {
      setBulkError('Select at least one property.');
      return;
    }
    if (!reason.trim()) {
      setBulkError('A reason is required for moderation changes.');
      return;
    }
    setBulkLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/v1/admin/properties/bulk-moderate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          items: selectedIds.map((id) => ({
            id,
            expectedVersion: selected[id],
            action,
            reason: reason.trim(),
          })),
        }),
      });
      const json: BulkResponse & { error?: { message?: string } } = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBulkError(json.error?.message ?? 'Bulk action failed. Please retry.');
        return;
      }
      setBulkResults(json.data ?? []);
      setReason('');
      fetchProperties(statusFilter, moderationFilter, search);
    } catch {
      setBulkError('Bulk action failed. Please retry.');
    } finally {
      setBulkLoading(false);
    }
  };

  const handleAction = async () => {
    if (!confirm) return;
    setActionLoading(true);
    setConfirmError(null);
    try {
      const res = await fetch(`${API_URL}/api/v1/admin/properties/${confirm.propertyId}/${confirm.action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setConfirmError('Action failed. Please retry.');
        return;
      }
      setConfirm(null);
      fetchProperties(statusFilter, moderationFilter, search);
    } catch {
      setConfirmError('Action failed. Please retry.');
    } finally {
      setActionLoading(false);
    }
  };

  useEffect(() => {
    if (bulkDialogOpen && !bulkLoading) {
      reasonInputRef.current?.focus();
    }
  }, [bulkDialogOpen, bulkLoading]);

  useEffect(() => {
    if (bulkError) bulkErrorRef.current?.focus();
  }, [bulkError]);

  useEffect(() => {
    if (bulkResults) bulkResultsRef.current?.focus();
  }, [bulkResults]);

  useEffect(() => {
    if (confirmError) confirmErrorRef.current?.focus();
  }, [confirmError]);

  if (loading) return <p className="text-gray-500">Loading properties...</p>;
  if (error) return <p className="text-red-500">{error}</p>;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Properties</h1>
        <div className="flex gap-2">
          {(['all', 'active', 'suspended'] as const).map((s) => (
            <Button
              key={s}
              variant={statusFilter === s ? 'default' : 'outline'}
              size="sm"
              onClick={() => {
                setStatusFilter(s);
                fetchProperties(s, moderationFilter, search);
              }}
            >
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </Button>
          ))}
        </div>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 p-4 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="moderation-filter" className="text-xs font-medium text-gray-500 uppercase">
              Moderation
            </label>
            <select
              id="moderation-filter"
              className="border border-gray-300 rounded-md px-2 py-1 text-sm"
              value={moderationFilter}
              onChange={(e) => setModerationFilter(e.target.value)}
            >
              <option value="all">All</option>
              {MODERATION_STATES.map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1 flex-1 min-w-[200px]">
            <label htmlFor="search-filter" className="text-xs font-medium text-gray-500 uppercase">
              Search
            </label>
            <input
              id="search-filter"
              type="text"
              className="border border-gray-300 rounded-md px-2 py-1 text-sm"
              placeholder="Search by title or owner"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') applyFilters(); }}
            />
          </div>
          <Button size="sm" onClick={applyFilters}>Apply filters</Button>
        </div>

        <div className="flex flex-wrap items-end gap-3 border-t border-gray-100 pt-3">
          <div className="flex flex-col gap-1 flex-1 min-w-[240px]">
            <label htmlFor="bulk-reason" className="text-xs font-medium text-gray-500 uppercase">
              Reason (required)
            </label>
            <input
              id="bulk-reason"
              type="text"
              className="border border-gray-300 rounded-md px-2 py-1 text-sm"
              placeholder="Reason for moderation change"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <Button
            size="sm"
            onClick={() => openBulkDialog('approve')}
            disabled={bulkLoading || selectedIds.length === 0}
          >
            {bulkLoading ? 'Processing…' : `Approve selected (${selectedIds.length})`}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={() => openBulkDialog('reject')}
            disabled={bulkLoading || selectedIds.length === 0}
          >
            {bulkLoading ? 'Processing…' : `Reject selected (${selectedIds.length})`}
          </Button>
        </div>

        {bulkError && (
          <p ref={bulkErrorRef} role="alert" tabIndex={-1} className="text-sm text-red-600">
            {bulkError}
          </p>
        )}

        {bulkResults && (
          <div ref={bulkResultsRef} role="status" aria-live="polite" tabIndex={-1} className="border-t border-gray-100 pt-3">
            <h2 className="text-sm font-semibold text-gray-900 mb-2">Bulk results</h2>
            <ul className="space-y-1 text-sm">
              {bulkResults.map((r) => (
                <li key={r.id} className={r.success ? 'text-green-700' : 'text-red-600'}>
                  {r.success ? 'Applied' : 'Not applied'} — {r.id}
                  {r.error ? `: ${r.error}` : ''}
                  {!r.success && r.code === 'STALE_VERSION' ? ' (listing changed since it was loaded; reload and retry)' : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                <input
                  type="checkbox"
                  aria-label="Select all properties"
                  checked={allSelected}
                  onChange={toggleSelectAll}
                />
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Title</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Moderation</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Price/night</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Created</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {properties.length === 0 && (
              <tr><td colSpan={7} className="px-4 py-6 text-center text-gray-400">No properties found</td></tr>
            )}
            {properties.map((p) => (
              <tr key={p.id} className="hover:bg-gray-50">
                <td className="px-4 py-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${p.title}`}
                    checked={Boolean(selected[p.id])}
                    onChange={() => toggleSelected(p)}
                  />
                </td>
                <td className="px-4 py-3 font-medium text-gray-900">{p.title}</td>
                <td className="px-4 py-3">
                  <Badge variant={p.status === 'active' ? 'default' : 'destructive'}>{p.status}</Badge>
                </td>
                <td className="px-4 py-3 text-gray-600">{p.moderation_state ?? '—'}</td>
                <td className="px-4 py-3 text-gray-600">${Number(p.price_per_night).toFixed(2)}</td>
                <td className="px-4 py-3 text-gray-600">{new Date(p.created_at).toLocaleDateString()}</td>
                <td className="px-4 py-3 space-x-2">
                  {p.status !== 'suspended' ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-red-600 border-red-300 hover:bg-red-50"
                      onClick={() => setConfirm({ propertyId: p.id, action: 'suspend' })}
                    >
                      Suspend
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-green-600 border-green-300 hover:bg-green-50"
                      onClick={() => setConfirm({ propertyId: p.id, action: 'activate' })}
                    >
                      Activate
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal
        open={Boolean(confirm)}
        onClose={() => {
          if (!actionLoading) {
            setConfirm(null);
            setConfirmError(null);
          }
        }}
        title={confirm ? `Confirm ${confirm.action}` : 'Confirm action'}
        description={
          confirm
            ? `Are you sure you want to ${confirm.action} this property?`
            : undefined
        }
        closeOnEscape={!actionLoading}
        closeOnBackdropClick={!actionLoading}
        initialFocusRef={confirmErrorRef}
      >
        {confirmError && (
          <p ref={confirmErrorRef} role="alert" tabIndex={-1} className="text-sm text-red-600 mb-3">
            {confirmError}
          </p>
        )}
        <div className="flex gap-3 justify-end">
          <Button
            variant="outline"
            onClick={() => {
              setConfirm(null);
              setConfirmError(null);
            }}
            disabled={actionLoading}
          >
            Cancel
          </Button>
          <Button
            variant={confirm?.action === 'suspend' ? 'destructive' : 'default'}
            onClick={handleAction}
            disabled={actionLoading}
          >
            {actionLoading ? 'Processing…' : confirm?.action === 'suspend' ? 'Suspend' : 'Activate'}
          </Button>
        </div>
      </Modal>

      <Modal
        open={bulkDialogOpen}
        onClose={() => {
          if (!bulkLoading) setBulkDialogOpen(false);
        }}
        title={
          pendingBulkAction === 'reject'
            ? `Reject selected properties (${selectedIds.length})`
            : `Approve selected properties (${selectedIds.length})`
        }
        description="A reason is required for moderation changes. Results are reported per property."
        closeOnEscape={!bulkLoading}
        closeOnBackdropClick={!bulkLoading}
        initialFocusRef={reasonInputRef}
      >
        <div className="space-y-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="bulk-dialog-reason" className="text-xs font-medium text-gray-500 uppercase">
              Reason (required)
            </label>
            <input
              id="bulk-dialog-reason"
              ref={reasonInputRef}
              type="text"
              className="border border-gray-300 rounded-md px-2 py-1 text-sm"
              placeholder="Reason for moderation change"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              aria-required="true"
              aria-invalid={bulkError ? true : undefined}
              aria-describedby={bulkError ? 'bulk-dialog-error' : undefined}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && pendingBulkAction && !bulkLoading) {
                  e.preventDefault();
                  handleBulkAction(pendingBulkAction);
                }
              }}
            />
          </div>

          {bulkError && (
            <p id="bulk-dialog-error" ref={bulkErrorRef} role="alert" tabIndex={-1} className="text-sm text-red-600">
              {bulkError}
            </p>
          )}

          {bulkResults && (
            <div ref={bulkResultsRef} role="status" aria-live="polite" tabIndex={-1}>
              <h3 className="text-sm font-semibold text-gray-900 mb-2">Bulk results</h3>
              <ul className="space-y-1 text-sm">
                {bulkResults.map((r) => (
                  <li key={r.id} className={r.success ? 'text-green-700' : 'text-red-600'}>
                    {r.success ? 'Applied' : 'Not applied'} — {r.id}
                    {r.error ? `: ${r.error}` : ''}
                    {!r.success && r.code === 'STALE_VERSION' ? ' (listing changed since it was loaded; reload and retry)' : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex gap-3 justify-end">
            <Button
              variant="outline"
              onClick={() => setBulkDialogOpen(false)}
              disabled={bulkLoading}
            >
              Cancel
            </Button>
            <Button
              variant={pendingBulkAction === 'reject' ? 'destructive' : 'default'}
              onClick={() => {
                if (pendingBulkAction) handleBulkAction(pendingBulkAction);
              }}
              disabled={bulkLoading}
            >
              {bulkLoading
                ? 'Processing…'
                : pendingBulkAction === 'reject'
                  ? 'Reject selected'
                  : 'Approve selected'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
