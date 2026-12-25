import { useState } from 'react';

import { AssistantPanel } from './assistant-panel';
import { DEFAULT_RAIL_ITEM, DEFAULT_TAB } from './data';
import { FleetRail } from './fleet-rail';
import { MobileRailSheet } from './mobile-rail-sheet';
import { PageWash } from './page-wash';
import { SHELL_TOKENS } from './shell-tokens';
import { WorkspacePanel } from './workspace-panel';

export function AppShell({
  active,
  vaultEnabled = false,
  onActiveChange,
  tabs,
  value,
  onValueChange,
  children,
  assistant,
  onSearch,
  onSettings,
  renderFooterAction,
  accountEmail,
  operatorProfile,
  onSignOut,
  toolbar,
}) {
  const [localRailItem, setLocalRailItem] = useState(DEFAULT_RAIL_ITEM);
  const [localTab, setLocalTab] = useState(DEFAULT_TAB);
  const railItem = active ?? localRailItem;
  const setRailItem = onActiveChange ?? setLocalRailItem;
  const tab = value ?? localTab;
  const setTab = onValueChange ?? setLocalTab;

  return (
    <div
      className={`workspace-shell shell-page-background relative flex h-svh min-h-0 w-full overflow-clip ${SHELL_TOKENS}`}
    >
      <PageWash />
      {/* The rail holds the side from lg up; below it the header opens it. */}
      <div className="hidden shrink-0 lg:flex">
        <FleetRail
          active={railItem}
          vaultEnabled={vaultEnabled}
          onActiveChange={setRailItem}
          onSearch={onSearch}
          onSettings={onSettings}
          renderFooterAction={renderFooterAction}
          accountEmail={accountEmail}
          operatorProfile={operatorProfile}
          onSignOut={onSignOut}
        />
      </div>
      <div className="workspace-shell-body relative flex min-w-0 flex-1 flex-col gap-4 py-6 lg:flex-row lg:gap-6">
        <MobileRailSheet
          active={railItem}
          vaultEnabled={vaultEnabled}
          onActiveChange={setRailItem}
          onSearch={onSearch}
          onSettings={onSettings}
          renderFooterAction={renderFooterAction}
          accountEmail={accountEmail}
          operatorProfile={operatorProfile}
          onSignOut={onSignOut}
        />
        {toolbar}
        <div className="workspace-shell-panels flex min-h-0 min-w-0 flex-1">
          <WorkspacePanel
            key={railItem}
            tabs={tabs}
            tab={tab}
            onTabChange={setTab}
          >
            {children}
          </WorkspacePanel>
          {assistant === undefined ? <AssistantPanel /> : assistant}
        </div>
      </div>
    </div>
  );
}
