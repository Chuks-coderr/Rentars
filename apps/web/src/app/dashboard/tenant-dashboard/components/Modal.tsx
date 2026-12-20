'use client';

import SharedModal from '@/components/ui/modal';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}

export default function Modal({
  isOpen,
  onClose,
  title,
  description,
  initialFocusRef,
  children,
}: ModalProps) {
  return (
    <SharedModal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      description={description}
      initialFocusRef={initialFocusRef}
    >
      {children}
    </SharedModal>
  );
}