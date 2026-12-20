'use client';

import { useEffect, useState } from 'react';
import { useUserRole } from '@/hooks/useUserRole';

export default function DashboardPage() {
  const role = useUserRole();
  const [isOffline, setIsOffline] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const updateStatus = () => setIsOffline(!window.navigator.onLine);
    updateStatus();

    window.addEventListener('online', updateStatus);
    window.addEventListener('offline', updateStatus);

    return () => {
      window.removeEventListener('online', updateStatus);
      window.removeEventListener('offline', updateStatus);
    };
  }, []);

  return (
    <div>
      <h1 className="text-3xl font-bold mb-4">Dashboard</h1>

      {isOffline && (
        <div
          role="alert"
          aria-live="assertive"
          className="mb-4 rounded border border-amber-300 bg-amber-50 p-4 text-amber-900"
        >
          <p className="font-semibold">You are offline</p>
          <p className="text-sm">
            Authenticated dashboard data is never cached and cannot be loaded while offline.
            Any content shown may be stale, and changes are disabled until you reconnect.
          </p>
        </div>
      )}

      <p className="text-gray-600">Welcome, {role}!</p>

      <div className="mt-6">
        <button
          type="button"
          disabled={isOffline}
          aria-disabled={isOffline}
          className="rounded bg-blue-600 px-4 py-2 text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          Refresh dashboard
        </button>
        {isOffline && (
          <p className="mt-2 text-sm text-gray-500">
            Actions that modify your account or bookings are unavailable while offline.
          </p>
        )}
      </div>
    </div>
  );
}