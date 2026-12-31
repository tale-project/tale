import {
  FolderKanban,
  LayoutDashboard,
  MessagesSquare,
  TrendingUp,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

type MetricsNavSlug = 'overview' | 'usage' | 'chats' | 'runs' | 'projects';

interface MetricsNavItem {
  slug: MetricsNavSlug;
  labelKey: MetricsNavSlug;
  icon: LucideIcon;
}

/**
 * Metrics sub-section catalog. Shared between the section's own route (mobile
 * tab strip) and the unified settings rail (inline expansion on desktop), so
 * the order and labels stay in one place. `slug` is the route filename; the
 * label resolves to `metrics.groups.<labelKey>`.
 */
export const METRICS_NAV_ITEMS: MetricsNavItem[] = [
  { slug: 'overview', labelKey: 'overview', icon: LayoutDashboard },
  { slug: 'usage', labelKey: 'usage', icon: TrendingUp },
  { slug: 'chats', labelKey: 'chats', icon: MessagesSquare },
  { slug: 'runs', labelKey: 'runs', icon: Workflow },
  { slug: 'projects', labelKey: 'projects', icon: FolderKanban },
];
