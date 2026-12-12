export interface AuthUser {
  id: string;
  email: string;
  fullName: string | null;
  createdAt: string;
}

export interface RegisterPayload {
  email: string;
  password: string;
  fullName?: string;
}

export interface LoginPayload {
  email: string;
  password: string;
}
