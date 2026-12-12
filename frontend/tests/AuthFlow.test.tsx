import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/components/AuthProvider';
import { CvUploadView } from '@/components/CvUploadView';
import { LoginView } from '@/components/LoginView';
import { Navbar } from '@/components/Navbar';
import { ProfileEditorView } from '@/components/ProfileEditorView';
import { RegisterView } from '@/components/RegisterView';
import * as api from '@/lib/api';

const pushMock = vi.fn();
const refreshMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    refresh: refreshMock,
  }),
  usePathname: () => '/',
}));

describe('Frontend Authentication Flow (M2)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    pushMock.mockReset();
    refreshMock.mockReset();
  });

  it('shows sign-in and create-account gates on Navbar, CvUploadView, and ProfileEditorView when unauthenticated', async () => {
    vi.spyOn(api, 'fetchCurrentUser').mockResolvedValue(null);
    const fetchProfileSpy = vi.spyOn(api, 'fetchProfile');

    render(
      <AuthProvider>
        <Navbar />
        <CvUploadView />
        <ProfileEditorView />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Sign in to upload your CV')).toBeInTheDocument();
    });

    expect(screen.getByText('Sign in to view your profile')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Sign In' }).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByRole('link', { name: 'Create Account' }).length).toBeGreaterThanOrEqual(2);
    expect(fetchProfileSpy).not.toHaveBeenCalled();
  });

  it('registers a new account on RegisterView and redirects to workspace', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'fetchCurrentUser').mockResolvedValue(null);
    const registerSpy = vi.spyOn(api, 'registerUser').mockResolvedValue({
      id: 'user_new',
      email: 'newuser@example.com',
      fullName: 'New User',
      createdAt: '2026-12-06T00:00:00.000Z',
    });

    render(
      <AuthProvider>
        <RegisterView />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Create your account' })).toBeInTheDocument();
    });

    await user.type(screen.getByLabelText(/Full name/i), 'New User');
    await user.type(screen.getByLabelText('Email address'), 'newuser@example.com');
    await user.type(screen.getByLabelText('Password'), 'Password123');
    await user.click(screen.getByRole('button', { name: 'Create Account' }));

    await waitFor(() => {
      expect(registerSpy).toHaveBeenCalledWith({
        email: 'newuser@example.com',
        password: 'Password123',
        fullName: 'New User',
      });
    });
    expect(pushMock).toHaveBeenCalledWith('/');
  });

  it('rejects multibyte passwords exceeding the 72-byte bcrypt limit on RegisterView', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'fetchCurrentUser').mockResolvedValue(null);
    const registerSpy = vi.spyOn(api, 'registerUser');

    render(
      <AuthProvider>
        <RegisterView />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Create your account' })).toBeInTheDocument();
    });

    await user.type(screen.getByLabelText('Email address'), 'emoji@example.com');
    await user.type(
      screen.getByLabelText('Password'),
      `A1${'😀'.repeat(18)}`,
    );
    await user.click(screen.getByRole('button', { name: 'Create Account' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Password must be at most 72 bytes in UTF-8 encoding.',
    );
    expect(registerSpy).not.toHaveBeenCalled();
  });

  it('displays server authentication error on failed login and logs in on valid credentials', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'fetchCurrentUser').mockResolvedValue(null);
    const loginSpy = vi
      .spyOn(api, 'loginUser')
      .mockRejectedValueOnce(
        new api.ApiClientError('Invalid email or password.', 401, 'INVALID_CREDENTIALS'),
      )
      .mockResolvedValueOnce({
        id: 'user_1',
        email: 'alex@example.com',
        fullName: 'Alex Verma',
        createdAt: '2026-12-06T00:00:00.000Z',
      });

    render(
      <AuthProvider>
        <LoginView />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'Sign in to AI Opportunity Scout' }),
      ).toBeInTheDocument();
    });

    await user.type(screen.getByLabelText('Email address'), 'alex@example.com');
    await user.type(screen.getByLabelText('Password'), 'WrongPass1');
    await user.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid email or password.');
    });

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'CorrectPass1');
    await user.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() => {
      expect(loginSpy).toHaveBeenCalledTimes(2);
      expect(pushMock).toHaveBeenCalledWith('/');
    });
  });

  it('logs out authenticated user from Navbar and redirects to /login', async () => {
    const user = userEvent.setup();
    const logoutSpy = vi.spyOn(api, 'logoutUser').mockResolvedValue(undefined);

    render(
      <AuthProvider
        skipInitialFetch
        initialUser={{
          id: 'user_1',
          email: 'alex@example.com',
          fullName: 'Alex Verma',
          createdAt: '2026-12-06T00:00:00.000Z',
        }}
      >
        <Navbar />
      </AuthProvider>,
    );

    expect(screen.getByText('Alex Verma')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Log out' }));

    await waitFor(() => {
      expect(logoutSpy).toHaveBeenCalledTimes(1);
      expect(pushMock).toHaveBeenCalledWith('/login');
    });
  });
});
