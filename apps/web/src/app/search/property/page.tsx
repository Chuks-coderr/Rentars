'use client';

export default function SearchPropertyPage() {
  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
      <div className="flex flex-col items-center gap-2 text-center">
        <h1 className="text-xl font-bold break-words sm:text-2xl">Property Details</h1>
        <p className="max-w-prose text-sm text-gray-600 sm:text-base">
          Use the search page to browse properties
        </p>
      </div>
    </main>
  );
}