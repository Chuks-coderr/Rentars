'use client';

import { useCallback, useEffect, useState } from 'react';
import type { UserProfile } from '@/types/profile';
import ProfileManagement from '@/components/dashboard/ProfileManagement';
import PropertyManagement from '@/components/dashboard/PropertyManagement';
import PropertyCalendar from '@/components/dashboard/PropertyCalendar';

// Private profile data must never be served from persistent caches (#1196).
const PROFILE_REQUEST_INIT: RequestInit = {
  cache: 'no-store',
  credentials: 'include',
};

export default function ProfilePage() {
  const [showCalendar, setShowCalendar] = useState(false);
  const [selectedPropertyId, setSelectedPropertyId] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(false);
  const [isStale, setIsStale] = useState(false);
  const [sessionKey, setSessionKey] = useState(0);

  const mockProperties = [
    {
      id: '1',
      title: 'Downtown Apartment',
      location: 'New York, NY',
      pricePerNight: 120,
    },
    {
      id: '2',
      title: 'Beach House',
      location: 'Miami, FL',
      pricePerNight: 200,
    },
  ];

  // The real profile is loaded from the API so the form never shows placeholder data (#918).
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [profileState, setProfileState] = useState<'loading' | 'ready' | 'error'>('loading');

  // Track connectivity so stale content is clearly marked and mutations are disabled offline.
  useEffect(() => {
    if (typeof navigator === 'undefined') return;
    const update = () => setIsOffline(!navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  // Clear user-specific state on logout or account switch so a previous user's
  // profile is never shown on a shared device (#1196).
  useEffect(() => {
    const resetSession = () => {
      setProfile(null);
      setProfileState('loading');
      setIsStale(false);
      setShowCalendar(false);
      setSelectedPropertyId(null);
      setSessionKey((k) => k + 1);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'token' || event.key === null) resetSession();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('auth:logout', resetSession);
    window.addEventListener('auth:account-switch', resetSession);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('auth:logout', resetSession);
      window.removeEventListener('auth:account-switch', resetSession);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setProfileState('loading');
    setIsStale(false);
    (async () => {
      try {
        const token = localStorage.getItem('token');
        if (!token) {
          if (!cancelled) {
            setProfile(null);
            setProfileState('error');
          }
          return;
        }
        const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000'}/api/profile`, {
          ...PROFILE_REQUEST_INIT,
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as UserProfile;
        if (!cancelled) {
          setProfile(data);
          setProfileState('ready');
          setIsStale(false);
        }
      } catch {
        if (!cancelled) {
          // Never fall back to cached private data; drop any in-memory copy.
          setProfile(null);
          setProfileState('error');
          setIsStale(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionKey]);

  const handleProfileUpdate = useCallback((data: Partial<UserProfile>) => {
    if (isOffline) return;
    setProfile((p) => (p ? { ...p, ...data } : p));
  }, [isOffline]);

  const handlePropertyEdit = (property: any) => {
  };

  const handlePropertyDelete = (id: string) => {
  };

  const handlePropertyAdd = () => {
    console.log('Add property');
  };

  const handleCalendarOpen = (propertyId: string) => {
    setSelectedPropertyId(propertyId);
    setShowCalendar(true);
  };

  return (
    <main className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-4xl mx-auto px-4 space-y-8">
        {/* Header */}
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Settings</h1>
          <p className="text-gray-600 mt-1">Manage your profile and properties</p>
        </div>

        {/* Offline / stale content notice */}
        {isOffline && (
          <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            You are offline. Profile and booking data may be stale, and changes are disabled until you reconnect.
          </p>
        )}
        {!isOffline && isStale && (
          <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            Showing stale content: your profile could not be refreshed. Reload to try again.
          </p>
        )}

        {/* Profile Management */}
        {profileState === 'loading' && (
          <p role="status" className="text-sm text-gray-600">Loading your profile…</p>
        )}
        {profileState === 'error' && (
          <p role="alert" className="text-sm text-red-700">
            {isOffline
              ? 'Your profile is unavailable offline. Reconnect to load your private data.'
              : 'We could not load your profile. Refresh the page to try again.'}
          </p>
        )}
        {profileState === 'ready' && profile && (
          <ProfileManagement profile={profile} onUpdate={handleProfileUpdate} />
        )}

        {/* Property Management */}
        <PropertyManagement
          properties={mockProperties}
          onAdd={isOffline ? undefined : handlePropertyAdd}
          onEdit={isOffline ? undefined : handlePropertyEdit}
          onDelete={isOffline ? undefined : handlePropertyDelete}
        />

        {/* Property Calendar */}
        {showCalendar && selectedPropertyId && !isOffline && (
          <PropertyCalendar
            propertyId={selectedPropertyId}
            onClose={() => setShowCalendar(false)}
          />
        )}
      </div>
    </main>
  );
}
