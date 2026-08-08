"use client";

import type { MouseEvent, ReactNode } from "react";

interface ConfirmSubmitButtonProps {
  message: string;
  className?: string;
  children: ReactNode;
}

/**
 * A submit button that asks for confirmation first (T030: "Editing a
 * verified quantity surfaces a confirmation ('this clears verification')").
 * Purely a client-side courtesy — with JS disabled the form still submits
 * normally and the domain layer (updateMeasurementQuantities) still clears
 * verification correctly; this just stops an accidental click first when JS
 * IS available.
 */
export function ConfirmSubmitButton({ message, className, children }: ConfirmSubmitButtonProps) {
  function handleClick(event: MouseEvent<HTMLButtonElement>): void {
    if (!window.confirm(message)) {
      event.preventDefault();
    }
  }

  return (
    <button type="submit" onClick={handleClick} className={className}>
      {children}
    </button>
  );
}
