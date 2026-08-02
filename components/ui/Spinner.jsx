import React from 'react';

export function Spinner({ className = 'w-8 h-8' }) {
  return (
    <div
      role="status"
      aria-label="Loading"
      className={`border-4 border-slate-200 border-t-primary-600 rounded-full animate-spin ${className}`}
    >
      <span className="sr-only">Loading…</span>
    </div>
  );
}
