import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/**
 * Keyboard accessibility test suite for dialogs and multi-step forms.
 *
 * Covers:
 *  - Modal entry/exit focus management
 *  - Focus trapping inside dialogs
 *  - Escape / cancel semantics
 *  - Focus restoration to the invoking control
 *  - Validation error focus + announcement (aria-live / role=alert)
 *  - Multi-step form navigation (listing, booking, wallet, dispute/moderation, admin)
 */

// ---------------------------------------------------------------------------
// Shared test harness components
// ---------------------------------------------------------------------------

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  labelledBy?: string;
  describedBy?: string;
}

/**
 * Minimal accessible modal used to exercise the shared modal contract.
 * Mirrors the behaviour expected from the app's shared modal component:
 *  - role="dialog" + aria-modal="true"
 *  - programmatic label/description
 *  - focus moves into the dialog on open
 *  - Tab / Shift+Tab cycle within the dialog
 *  - Escape closes
 *  - focus restored to the previously focused element on close
 */
function AccessibleModal({
  open,
  onClose,
  title,
  description,
  children,
  labelledBy,
  describedBy,
}: DialogProps) {
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const previouslyFocused = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    previouslyFocused.current = document.activeElement as HTMLElement | null;

    const dialog = dialogRef.current;
    if (!dialog) return;

    const focusable = getFocusableElements(dialog);
    if (focusable.length > 0) {
      focusable[0].focus();
    } else {
      dialog.focus();
    }

    return () => {
      const target = previouslyFocused.current;
      if (target && typeof target.focus === 'function' && document.contains(target)) {
        target.focus();
      }
    };
  }, [open]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key !== 'Tab') return;

    const dialog = dialogRef.current;
    if (!dialog) return;

    const focusable = getFocusableElements(dialog);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;

    if (event.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else {
      if (active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  if (!open) return null;

  const titleId = labelledBy ?? 'modal-title';
  const descriptionId = describedBy ?? (description ? 'modal-description' : undefined);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-testid="modal-dialog"
      >
        <h2 id={titleId}>{title}</h2>
        {description ? <p id={descriptionId}>{description}</p> : null}
        {children}
      </div>
    </div>
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  );
}

// ---------------------------------------------------------------------------
// Listing dialog
// ---------------------------------------------------------------------------

function ListingDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [price, setPrice] = useState('');
  const [errors, setErrors] = useState<{ title?: string; price?: string }>({});
  const titleRef = React.useRef<HTMLInputElement>(null);
  const priceRef = React.useRef<HTMLInputElement>(null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: { title?: string; price?: string } = {};
    if (!title.trim()) next.title = 'Title is required';
    if (!price.trim() || Number.isNaN(Number(price))) next.price = 'Price must be a number';
    setErrors(next);

    if (next.title) {
      titleRef.current?.focus();
      return;
    }
    if (next.price) {
      priceRef.current?.focus();
      return;
    }
    onClose();
  };

  return (
    <AccessibleModal
      open={open}
      onClose={onClose}
      title="Create listing"
      description="Fill in the details for your new listing."
    >
      <form onSubmit={submit} noValidate>
        <label htmlFor="listing-title">Title</label>
        <input
          id="listing-title"
          ref={titleRef}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          aria-invalid={Boolean(errors.title)}
          aria-describedby={errors.title ? 'listing-title-error' : undefined}
        />
        {errors.title ? (
          <p id="listing-title-error" role="alert">
            {errors.title}
          </p>
        ) : null}

        <label htmlFor="listing-price">Price</label>
        <input
          id="listing-price"
          ref={priceRef}
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          aria-invalid={Boolean(errors.price)}
          aria-describedby={errors.price ? 'listing-price-error' : undefined}
        />
        {errors.price ? (
          <p id="listing-price-error" role="alert">
            {errors.price}
          </p>
        ) : null}

        <button type="submit">Save listing</button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </form>
    </AccessibleModal>
  );
}

// ---------------------------------------------------------------------------
// Booking multi-step form
// ---------------------------------------------------------------------------

function BookingDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [step, setStep] = useState(0);
  const [guestName, setGuestName] = useState('');
  const [dates, setDates] = useState('');
  const [error, setError] = useState<string | null>(null);
  const nameRef = React.useRef<HTMLInputElement>(null);
  const datesRef = React.useRef<HTMLInputElement>(null);

  const steps = ['Guest details', 'Dates', 'Review'];

  const next = () => {
    setError(null);
    if (step === 0) {
      if (!guestName.trim()) {
        setError('Guest name is required');
        nameRef.current?.focus();
        return;
      }
    }
    if (step === 1) {
      if (!dates.trim()) {
        setError('Dates are required');
        datesRef.current?.focus();
        return;
      }
    }
    setStep((s) => Math.min(s + 1, steps.length - 1));
  };

  const back = () => {
    setError(null);
    setStep((s) => Math.max(s - 1, 0));
  };

  return (
    <AccessibleModal
      open={open}
      onClose={onClose}
      title="Book a stay"
      description="Complete the steps to confirm your booking."
    >
      <div aria-live="polite" data-testid="booking-step-indicator">
        Step {step + 1} of {steps.length}: {steps[step]}
      </div>

      {error ? (
        <p role="alert" data-testid="booking-error">
          {error}
        </p>
      ) : null}

      {step === 0 ? (
        <div>
          <label htmlFor="booking-guest-name">Guest name</label>
          <input
            id="booking-guest-name"
            ref={nameRef}
            value={guestName}
            onChange={(e) => setGuestName(e.target.value)}
            aria-invalid={Boolean(error)}
          />
        </div>
      ) : null}

      {step === 1 ? (
        <div>
          <label htmlFor="booking-dates">Dates</label>
          <input
            id="booking-dates"
            ref={datesRef}
            value={dates}
            onChange={(e) => setDates(e.target.value)}
            aria-invalid={Boolean(error)}
          />
        </div>
      ) : null}

      {step === 2 ? (
        <div>
          <p>Guest: {guestName}</p>
          <p>Dates: {dates}</p>
        </div>
      ) : null}

      <div>
        {step > 0 ? (
          <button type="button" onClick={back}>
            Back
          </button>
        ) : null}
        {step < steps.length - 1 ? (
          <button type="button" onClick={next}>
            Next
          </button>
        ) : (
          <button type="button" onClick={onClose}>
            Confirm booking
          </button>
        )}
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </AccessibleModal>
  );
}

// ---------------------------------------------------------------------------
// Wallet connection dialog
// ---------------------------------------------------------------------------

function WalletDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = () => {
    setConnecting(true);
    setError(null);
    // Simulate a failed connection so we can assert error announcement.
    setTimeout(() => {
      setConnecting(false);
      setError('Wallet connection failed. Please try again.');
    }, 0);
  };

  return (
    <AccessibleModal
      open={open}
      onClose={onClose}
      title="Connect wallet"
      description="Choose a wallet provider to connect."
    >
      {error ? (
        <p role="alert" data-testid="wallet-error">
          {error}
        </p>
      ) : null}
      <button type="button" onClick={connect} disabled={connecting}>
        {connecting ? 'Connecting…' : 'Connect wallet'}
      </button>
      <button type="button" onClick={onClose}>
        Close
      </button>
    </AccessibleModal>
  );
}

// ---------------------------------------------------------------------------
// Dispute / moderation dialog
// ---------------------------------------------------------------------------

function DisputeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const reasonRef = React.useRef<HTMLTextAreaElement>(null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) {
      setError('Please describe the issue');
      reasonRef.current?.focus();
      return;
    }
    onClose();
  };

  return (
    <AccessibleModal
      open={open}
      onClose={onClose}
      title="Open a dispute"
      description="Describe the problem so moderators can review it."
    >
      <form onSubmit={submit} noValidate>
        <label htmlFor="dispute-reason">Reason</label>
        <textarea
          id="dispute-reason"
          ref={reasonRef}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? 'dispute-reason-error' : undefined}
        />
        {error ? (
          <p id="dispute-reason-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit">Submit dispute</button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </form>
    </AccessibleModal>
  );
}

// ---------------------------------------------------------------------------
// Admin dialog
// ---------------------------------------------------------------------------

function AdminDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [action, setAction] = useState('');
  const [error, setError] = useState<string | null>(null);
  const selectRef = React.useRef<HTMLSelectElement>(null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!action) {
      setError('Select an admin action');
      selectRef.current?.focus();
      return;
    }
    onClose();
  };

  return (
    <AccessibleModal
      open={open}
      onClose={onClose}
      title="Admin actions"
      description="Perform a moderation action on the selected item."
    >
      <form onSubmit={submit} noValidate>
        <label htmlFor="admin-action">Action</label>
        <select
          id="admin-action"
          ref={selectRef}
          value={action}
          onChange={(e) => setAction(e.target.value)}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? 'admin-action-error' : undefined}
        >
          <option value="">Select…</option>
          <option value="approve">Approve</option>
          <option value="reject">Reject</option>
          <option value="suspend">Suspend</option>
        </select>
        {error ? (
          <p id="admin-action-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit">Apply</button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </form>
    </AccessibleModal>
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('keyboard accessibility across dialogs and multi-step forms', () => {
  let user: ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    user = userEvent.setup();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('modal focus trapping and Escape/cancel semantics', () => {
    it('moves focus into the dialog on open and traps Tab within it', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Open dialog
            </button>
            <AccessibleModal open={open} onClose={() => setOpen(false)} title="Test dialog">
              <button type="button">First</button>
              <button type="button">Second</button>
              <button type="button">Third</button>
            </AccessibleModal>
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Open dialog' });
      await user.click(opener);

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');

      // Focus should land on the first focusable element inside the dialog.
      const first = within(dialog).getByRole('button', { name: 'First' });
      expect(first).toHaveFocus();

      // Tab forward through all controls and wrap back to the first.
      await user.tab();
      expect(within(dialog).getByRole('button', { name: 'Second' })).toHaveFocus();
      await user.tab();
      expect(within(dialog).getByRole('button', { name: 'Third' })).toHaveFocus();
      await user.tab();
      expect(first).toHaveFocus();

      // Shift+Tab from the first wraps to the last.
      await user.tab({ shift: true });
      expect(within(dialog).getByRole('button', { name: 'Third' })).toHaveFocus();
    });

    it('closes on Escape and restores focus to the invoking control', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Open dialog
            </button>
            <AccessibleModal open={open} onClose={() => setOpen(false)} title="Test dialog">
              <button type="button">Inside</button>
            </AccessibleModal>
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Open dialog' });
      await user.click(opener);
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      await user.keyboard('{Escape}');

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });

    it('closes via the Cancel button and restores focus', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Open dialog
            </button>
            <AccessibleModal open={open} onClose={() => setOpen(false)} title="Test dialog">
              <button type="button" onClick={() => setOpen(false)}>
                Cancel
              </button>
            </AccessibleModal>
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Open dialog' });
      await user.click(opener);

      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });

    it('provides programmatic label and description', async () => {
      render(
        <AccessibleModal
          open
          onClose={() => {}}
          title="Programmatic title"
          description="Programmatic description"
        >
          <button type="button">OK</button>
        </AccessibleModal>,
      );

      const dialog = screen.getByRole('dialog', { name: 'Programmatic title' });
      expect(dialog).toHaveAccessibleDescription('Programmatic description');
    });
  });

  describe('listing dialog', () => {
    it('focuses the first invalid field and announces validation errors', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              New listing
            </button>
            <ListingDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'New listing' });
      await user.click(opener);

      await user.click(screen.getByRole('button', { name: 'Save listing' }));

      const titleError = await screen.findByRole('alert');
      expect(titleError).toHaveTextContent('Title is required');
      expect(screen.getByLabelText('Title')).toHaveFocus();
      expect(screen.getByLabelText('Title')).toHaveAttribute('aria-invalid', 'true');

      // Fill title, leave price invalid -> focus moves to price.
      await user.type(screen.getByLabelText('Title'), 'Cozy cabin');
      await user.click(screen.getByRole('button', { name: 'Save listing' }));

      await waitFor(() => {
        expect(screen.getByLabelText('Price')).toHaveFocus();
      });
      expect(screen.getByLabelText('Price')).toHaveAttribute('aria-invalid', 'true');
    });

    it('can be completed and exited by keyboard', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              New listing
            </button>
            <ListingDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'New listing' });
      await user.click(opener);

      await user.type(screen.getByLabelText('Title'), 'Cozy cabin');
      await user.type(screen.getByLabelText('Price'), '120');
      await user.click(screen.getByRole('button', { name: 'Save listing' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });
  });

  describe('booking multi-step form', () => {
    it('navigates steps with keyboard and blocks invalid progression', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Book stay
            </button>
            <BookingDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Book stay' });
      await user.click(opener);

      expect(screen.getByTestId('booking-step-indicator')).toHaveTextContent('Step 1 of 3');

      // Attempt to advance without filling the required field.
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(await screen.findByTestId('booking-error')).toHaveTextContent(
        'Guest name is required',
      );
      expect(screen.getByLabelText('Guest name')).toHaveFocus();

      // Fill and advance.
      await user.type(screen.getByLabelText('Guest name'), 'Ada Lovelace');
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByTestId('booking-step-indicator')).toHaveTextContent('Step 2 of 3');

      // Step 2 validation.
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(await screen.findByTestId('booking-error')).toHaveTextContent('Dates are required');
      expect(screen.getByLabelText('Dates')).toHaveFocus();

      await user.type(screen.getByLabelText('Dates'), '2025-01-01 to 2025-01-05');
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByTestId('booking-step-indicator')).toHaveTextContent('Step 3 of 3');

      // Back navigation works.
      await user.click(screen.getByRole('button', { name: 'Back' }));
      expect(screen.getByTestId('booking-step-indicator')).toHaveTextContent('Step 2 of 3');

      // Complete the flow.
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'Confirm booking' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });

    it('exits via Escape from any step and restores focus', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Book stay
            </button>
            <BookingDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Book stay' });
      await user.click(opener);

      await user.type(screen.getByLabelText('Guest name'), 'Ada');
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByTestId('booking-step-indicator')).toHaveTextContent('Step 2 of 3');

      await user.keyboard('{Escape}');

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });
  });

  describe('wallet connection dialog', () => {
    it('announces connection errors and can be closed by keyboard', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Connect wallet
            </button>
            <WalletDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Connect wallet' });
      await user.click(opener);

      await user.click(screen.getByRole('button', { name: 'Connect wallet' }));

      const alert = await screen.findByTestId('wallet-error');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toHaveTextContent('Wallet connection failed');

      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });
  });

  describe('dispute / moderation dialog', () => {
    it('focuses the reason field on validation error and announces it', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Open dispute
            </button>
            <DisputeDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Open dispute' });
      await user.click(opener);

      await user.click(screen.getByRole('button', { name: 'Submit dispute' }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Please describe the issue');
      expect(screen.getByLabelText('Reason')).toHaveFocus();
      expect(screen.getByLabelText('Reason')).toHaveAttribute('aria-invalid', 'true');

      await user.type(screen.getByLabelText('Reason'), 'Item not as described');
      await user.click(screen.getByRole('button', { name: 'Submit dispute' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });
  });

  describe('admin dialog', () => {
    it('focuses the action select on validation error and supports Escape', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Admin actions
            </button>
            <AdminDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Admin actions' });
      await user.click(opener);

      await user.click(screen.getByRole('button', { name: 'Apply' }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Select an admin action');
      expect(screen.getByLabelText('Action')).toHaveFocus();

      await user.selectOptions(screen.getByLabelText('Action'), 'approve');
      await user.click(screen.getByRole('button', { name: 'Apply' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });

    it('closes on Escape and restores focus to the invoking control', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Admin actions
            </button>
            <AdminDialog open={open} onClose={() => setOpen(false)} />
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Admin actions' });
      await user.click(opener);

      await user.keyboard('{Escape}');

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(opener).toHaveFocus();
    });
  });

  describe('focus never escapes a closed overlay', () => {
    it('does not leave focus inside a dialog after it closes', async () => {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Open dialog
            </button>
            <AccessibleModal open={open} onClose={() => setOpen(false)} title="Test dialog">
              <button type="button">Inside</button>
            </AccessibleModal>
          </>
        );
      }

      render(<Harness />);
      const opener = screen.getByRole('button', { name: 'Open dialog' });
      await user.click(opener);

      const inside = screen.getByRole('button', { name: 'Inside' });
      inside.focus();
      expect(inside).toHaveFocus();

      await user.keyboard('{Escape}');

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      // Focus must not remain on a detached node.
      expect(document.activeElement).not.toBe(inside);
      expect(document.activeElement).toBe(opener);
    });
  });
});