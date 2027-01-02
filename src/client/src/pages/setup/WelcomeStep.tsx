import { Card } from '../../components/Shared';
import { InlineNotice, StepActions } from './shared';

const features = [
  { title: 'Your Apple Account', desc: 'SideLink signs apps with it. It tells you when Apple wants a code or a new sign-in.' },
  { title: 'Your devices', desc: 'SideLink finds your iPhone or iPad on a cable or over Wi-Fi.' },
  { title: 'The iPhone app', desc: 'It comes with SideLink. You can add it to see your apps from your iPhone.' },
  { title: 'Problems', desc: 'When something does not work, SideLink says so and tells you what to do.' },
];

export function WelcomeStep({ onNext }: { onNext: () => void }) {
  return (
    <div>
      <div className="mb-6 grid gap-4 lg:grid-cols-2">
        {features.map(f => (
          <Card key={f.title} className="p-4">
            <p className="text-[15px] font-semibold text-[var(--sl-text)]">{f.title}</p>
            <p className="mt-2 text-[13px] leading-6 text-[var(--sl-muted)]">{f.desc}</p>
          </Card>
        ))}
      </div>

      <InlineNotice title="At the end you know">
        Whether SideLink can sign in to Apple and find your device from this computer. Without both it cannot install anything.
      </InlineNotice>

      <StepActions onNext={onNext} nextLabel="Get started" />
    </div>
  );
}
