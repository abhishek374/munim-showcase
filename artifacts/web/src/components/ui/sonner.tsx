import { Toaster as Sonner } from 'sonner';
import { useTheme } from '@/context/ThemeContext';

type ToasterProps = React.ComponentProps<typeof Sonner>;

/**
 * Toasts: dark pill, bottom centre, ~2.6s per the v2 handoff.
 *
 * Previously this pulled the theme from `next-themes` — a Next.js package in a
 * Vite app. It was never mounted, so the bad import never surfaced. It now
 * reads our ThemeContext.
 */
const Toaster = ({ ...props }: ToasterProps) => {
  const { theme } = useTheme();

  return (
    <Sonner
      theme={theme}
      position="bottom-center"
      duration={2600}
      className="toaster group"
      toastOptions={{
        style: {
          background: 'var(--ink)',
          color: 'var(--bg)',
          border: 'none',
          borderRadius: '999px',
          fontSize: '13px',
          padding: '10px 18px',
          width: 'auto',
          margin: '0 auto',
        },
        classNames: {
          // `!text-inherit` — sonner's own theme CSS sets a muted grey on the
          // description that is unreadable on our inverted (--ink) pill.
          description: '!text-inherit opacity-70',
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
