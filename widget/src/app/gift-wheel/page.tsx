import { GiftWheel } from '@/features/gift-wheel/gift-wheel';
import './gift-wheel.css';

export default async function Page({ searchParams }: { searchParams: Promise<{ widget?: string; api?: string }> }) {
  const query = await searchParams;
  return <GiftWheel widget={query.widget || ''} api={query.api || ''} />;
}
