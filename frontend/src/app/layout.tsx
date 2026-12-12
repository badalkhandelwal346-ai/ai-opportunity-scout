import type { Metadata } from 'next';
import { AuthProvider } from '@/components/AuthProvider';
import { Navbar } from '@/components/Navbar';
import './globals.css';

export const metadata: Metadata = {
  title: 'AI Opportunity Scout — Profile Intelligence',
  description:
    'Upload your CV in PDF format, extract structured profile intelligence with NVIDIA Nemotron, and review or edit your saved profile.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#FAF8F4] text-[#122033]">
        <AuthProvider>
          <Navbar />
          <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-10">{children}</main>
        </AuthProvider>
      </body>
    </html>
  );
}
