'use client';

import { LanguageProvider } from '@/components/LanguageProvider';
import { BrandProvider } from '@/components/BrandProvider';
import { ModelRegistrySync } from '@/components/ModelRegistrySync';
import { AssetServerSync } from '@/components/AssetServerSync';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import type { Locale } from '@/lib/i18n';

export function LocalizedWorkspace({ initialLocale }: { initialLocale: Locale }) {
  return (
    <LanguageProvider initialLocale={initialLocale}>
      <BrandProvider>
        <ModelRegistrySync />
        <AssetServerSync />
        <WorkspaceShell />
      </BrandProvider>
    </LanguageProvider>
  );
}

