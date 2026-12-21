"use client";

import React, { forwardRef } from "react";
import Link from "next/link";
import type { CampaignPlantingSite } from "@/services/campaign-geolocation.service";

export interface PlantingSitesTableProps {
  sites: CampaignPlantingSite[];
  selectedSiteId?: string;
  onSelectSite?: (siteId: string) => void;
  isLoading?: boolean;
  emptyMessage?: string;
}

function formatCoordinates(latitude: number, longitude: number): string {
  return `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`;
}

export const PlantingSitesTable = forwardRef<HTMLButtonElement, PlantingSitesTableProps>(
  function PlantingSitesTable(
    {
      sites,
      selectedSiteId,
      onSelectSite,
      isLoading = false,
      emptyMessage = "No planting sites match the current filters.",
    },
    selectedControlRef,
  ) {
    return (
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950/70 overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Planting sites</h2>
            <p className="text-xs text-zinc-500">Browse campaign locations without using the map.</p>
          </div>
          <p className="text-xs text-zinc-400 tabular-nums" aria-live="polite">
            {sites.length} site{sites.length === 1 ? "" : "s"}
          </p>
        </div>

        {isLoading ? (
          <div className="px-4 py-10 text-center text-sm text-zinc-400" role="status" aria-live="polite">
            Loading planting sites...
          </div>
        ) : sites.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-zinc-400" role="status" aria-live="polite">
            {emptyMessage}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse text-left text-sm">
              <caption className="sr-only">Campaign planting sites</caption>
              <thead className="bg-zinc-900/70 text-xs uppercase tracking-wide text-zinc-400">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium">Campaign</th>
                  <th scope="col" className="px-4 py-3 font-medium">Region / location</th>
                  <th scope="col" className="px-4 py-3 font-medium">Species</th>
                  <th scope="col" className="px-4 py-3 font-medium">Trees</th>
                  <th scope="col" className="px-4 py-3 font-medium">Status</th>
                  <th scope="col" className="px-4 py-3 font-medium">Coordinates</th>
                  <th scope="col" className="px-4 py-3 font-medium">Raised / goal</th>
                  <th scope="col" className="px-4 py-3 font-medium">Select</th>
                </tr>
              </thead>
              <tbody>
                {sites.map((site) => {
                  const isSelected = site.id === selectedSiteId;
                  return (
                    <tr
                      key={site.id}
                      aria-selected={isSelected}
                      className={`border-t border-zinc-800 align-top ${isSelected ? "bg-fundable-purple/10" : "bg-transparent"}`}
                    >
                      <th scope="row" className="px-4 py-3 font-medium text-zinc-100">
                        <Link
                          href={`/campaigns/${site.campaignId}`}
                          className="underline-offset-2 hover:text-fundable-purple hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple rounded-sm"
                        >
                          {site.campaignName}
                        </Link>
                      </th>
                      <td className="px-4 py-3 text-zinc-300">
                        <div>{site.region || "Unknown region"}</div>
                        <div className="text-xs text-zinc-500">{site.location || "No location label"}</div>
                      </td>
                      <td className="px-4 py-3 text-zinc-300">
                        {site.species.length > 0 ? site.species.join(", ") : "Unknown"}
                      </td>
                      <td className="px-4 py-3 text-zinc-300 tabular-nums">{site.treeCount.toLocaleString()}</td>
                      <td className="px-4 py-3 text-zinc-300">{site.status}</td>
                      <td className="px-4 py-3 text-zinc-300 tabular-nums">
                        {formatCoordinates(site.latitude, site.longitude)}
                      </td>
                      <td className="px-4 py-3 text-zinc-300 tabular-nums">
                        {site.raisedAmount} / {site.goalAmount}
                      </td>
                      <td className="px-4 py-3">
                        <button
                          ref={isSelected ? selectedControlRef : undefined}
                          type="button"
                          aria-label={`Select ${site.campaignName} planting site`}
                          aria-pressed={isSelected}
                          onClick={() => onSelectSite?.(site.id)}
                          className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fundable-purple ${
                            isSelected
                              ? "border-fundable-purple bg-fundable-purple text-white"
                              : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-500 hover:bg-zinc-800"
                          }`}
                        >
                          {isSelected ? "Selected" : "Select"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  },
);
