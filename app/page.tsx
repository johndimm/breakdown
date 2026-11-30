"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import Breakdown from "@/components/Breakdown";

function BreakdownPage() {
  const searchParams = useSearchParams();
  const csvUrl = searchParams.get("url") || undefined;
  const title = searchParams.get("title") || undefined;

  return <Breakdown csvUrl={csvUrl} title={title} />;
}

export default function Page() {
  return (
    <Suspense fallback={<div className="loading"><p>Loading...</p></div>}>
      <BreakdownPage />
    </Suspense>
  );
}
