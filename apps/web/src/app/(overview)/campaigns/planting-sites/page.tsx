"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, MapPin, Trees, Layers } from "lucide-react";
import { PlantingSitesMap } from "@/components/modules/campaign/geolocation/PlantingSitesMap";
import { PlantingSitesTable } from "@/components/modules/campaign/geolocation/PlantingSitesTable";
import {
  filterPlantingSites,
  getPlantingSiteFilterOptions,
  type CampaignPlantingSite,
  type PlantingSiteDiscoveryFilters,
  type PlantingSitesStats,
} from "@/services/campaign-geolocation.service";

type ViewMode = "both" | "map" | "table";

export default function PlantingSitesPage() {
  const [sites, setSites] = useState<CampaignPlantingSite[]>([]);
  const [stats, setStats] = useState<PlantingSitesStats | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<PlantingSiteDiscoveryFilters>({});
  const [viewMode, setViewMode] = useState<ViewMode>("both");
  const [selectedSiteId, setSelectedSiteId] = useState<string | undefined>(undefined);
  const selectedRowRef = useRef<HTMLButtonElement>(null);
  const shouldRestoreFocusRef = useRef(false);

  useEffect(() => {
    let cancelled = false;

    async function loadPlantingSites() {
      try {
        const res = await fetch("/api/campaigns/planting-sites");
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const payload = await res.json();
        if (cancelled) return;
        setSites(payload.data ?? []);
        setStats(payload.stats ?? undefined);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to load planting sites");
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    loadPlantingSites();
    return () => {
      cancelled = true;
    };
  }, []);

  const filterOptions = useMemo(() => getPlantingSiteFilterOptions(sites), [sites]);
  const filteredSites = useMemo(() => filterPlantingSites(sites, filters), [sites, filters]);

  useEffect(() => {
    if (!selectedSiteId) return;
    if (!filteredSites.some((site) => site.id === selectedSiteId)) {
      setSelectedSiteId(undefined);
    }
  }, [filteredSites, selectedSiteId]);

  useEffect(() => {
    if (!shouldRestoreFocusRef.current || !selectedSiteId || viewMode === "map") return;
    selectedRowRef.current?.focus();
    shouldRestoreFocusRef.current = false;
  }, [selectedSiteId, filteredSites, viewMode]);

  function updateFilter(key: keyof PlantingSiteDiscoveryFilters, value: string) {
    shouldRestoreFocusRef.current = true;
    setFilters((current) => ({
      ...current,
      [key]: value || undefined,
    }));
  }

  function handleSelectSite(siteId: string) {
    shouldRestoreFocusRef.current = true;
    setSelectedSiteId(siteId);
  }

  const showMap = viewMode !== "table";
  const showTable = viewMode !== "map";

  return (
    <div className="container mx-auto px-4 py-8 max-w-6xl space-y-8">
      <div className="flex items-center gap-2">
        <Link
          href="/campaigns"
          className="inline-flex items-center text-xs font-medium text-zinc-400 hover:text-zinc-200 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple rounded-sm"
        >
          <ArrowLeft className="mr-1 h-3.5 w-3.5" /> Back to Campaigns
        </Link>
      </div>

      <div className="border-b border-zinc-800 pb-6">
        <h1 className="text-3xl font-extrabold text-zinc-50 tracking-tight flex items-center gap-3">
          <MapPin className="h-8 w-8 text-emerald-500" />
          Global Planting Sites
        </h1>
        <p className="mt-1 text-sm text-zinc-400">
          Every active campaign planting location worldwide — tree counts and species from stored
          GPS coordinates.
        </p>
      </div>

      <section
        aria-label="Planting site statistics"
        className="grid grid-cols-2 gap-4 sm:grid-cols-4"
      >
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <MapPin className="h-4 w-4 text-emerald-400" /> Planting Sites
          </div>
          <p className="mt-2 text-2xl font-black text-zinc-50 tabular-nums">
            {isLoading ? "…" : (stats?.totalSites ?? 0).toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <Layers className="h-4 w-4 text-purple-400" /> Campaigns Mapped
          </div>
          <p className="mt-2 text-2xl font-black text-zinc-50 tabular-nums">
            {isLoading ? "…" : (stats?.totalCampaigns ?? 0).toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <Trees className="h-4 w-4 text-emerald-400" /> Total Trees
          </div>
          <p className="mt-2 text-2xl font-black text-zinc-50 tabular-nums">
            {isLoading ? "…" : (stats?.totalTrees ?? 0).toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <Trees className="h-4 w-4 text-amber-400" /> Species
          </div>
          <p className="mt-2 text-2xl font-black text-zinc-50 tabular-nums">
            {isLoading ? "…" : (stats?.speciesCounts.length ?? 0).toLocaleString()}
          </p>
        </div>
      </section>

      <section aria-label="Planting site filters" className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Find planting sites</h2>
            <p className="text-xs text-zinc-500">Filters apply to both the map and the table.</p>
          </div>
          <div className="flex flex-wrap gap-2" aria-label="View mode">
            {(["both", "map", "table"] as const).map((mode) => {
              const label = mode === "both" ? "Both" : mode === "map" ? "Map" : "Table";
              const pressed = viewMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={pressed}
                  onClick={() => setViewMode(mode)}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple ${
                    pressed
                      ? "border-fundable-purple bg-fundable-purple text-white"
                      : "border-zinc-700 bg-zinc-950 text-zinc-200 hover:border-zinc-500"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-3 md:grid-cols-4">
          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            Search
            <input
              type="search"
              value={filters.search ?? ""}
              onChange={(event) => updateFilter("search", event.target.value)}
              placeholder="Campaign, location, region, species"
              className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            Species
            <select
              value={filters.species ?? ""}
              onChange={(event) => updateFilter("species", event.target.value)}
              className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple"
            >
              <option value="">All species</option>
              {filterOptions.species.map((species) => (
                <option key={species} value={species}>{species}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            Region
            <select
              value={filters.region ?? ""}
              onChange={(event) => updateFilter("region", event.target.value)}
              className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple"
            >
              <option value="">All regions</option>
              {filterOptions.regions.map((region) => (
                <option key={region} value={region}>{region}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            Status
            <select
              value={filters.status ?? ""}
              onChange={(event) => updateFilter("status", event.target.value)}
              className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple"
            >
              <option value="">All statuses</option>
              {filterOptions.statuses.map((status) => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>
          </label>
        </div>

        <p className="text-xs text-zinc-400" aria-live="polite">
          Showing {filteredSites.length} of {sites.length} planting site{sites.length === 1 ? "" : "s"}.
        </p>
      </section>

      {error ? (
        <div
          className="flex min-h-[320px] items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-950 px-6 text-center"
          role="alert"
        >
          <div>
            <p className="text-sm font-semibold text-red-400">Failed to load planting sites</p>
            <p className="mt-1 text-xs text-zinc-500">{error}</p>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {showMap && (
            <section aria-label="Planting sites map" className="rounded-2xl overflow-hidden border border-zinc-800">
              <PlantingSitesMap
                sites={filteredSites}
                stats={stats}
                isLoading={isLoading}
                selectedSiteId={selectedSiteId}
                onSiteSelect={handleSelectSite}
              />
            </section>
          )}

          {showTable && (
            <section aria-label="Planting sites table">
              <PlantingSitesTable
                ref={selectedRowRef}
                sites={filteredSites}
                selectedSiteId={selectedSiteId}
                onSelectSite={handleSelectSite}
                isLoading={isLoading}
              />
            </section>
          )}
        </div>
      )}

      <p className="text-xs text-zinc-500">
        Tree counts are distributed evenly across a campaign&apos;s stored GPS coordinates, so the
        map total never exceeds the campaign&apos;s verified planting count.
      </p>
    </div>
  );
}
