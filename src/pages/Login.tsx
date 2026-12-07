import { useState, useEffect } from "react";
import { Link, useNavigate, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import Logo from "@/components/shared/Logo";
import { useAuth } from "../contexts/AuthContext";
import { useTheme } from "../contexts/ThemeContext";
import { Loader2, AlertCircle } from "lucide-react";
import { AuthApiError } from '@supabase/supabase-js';
import { fetchRegisterStatus } from "@/services/registrationService";

interface LoginProps {
  /** Optional notice banner (e.g. the /register fallback when the flag is off). */
  notice?: string;
}

const Login = ({ notice }: LoginProps) => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  
  const navigate = useNavigate();
  const location = useLocation();
  const { login } = useAuth();
  const { language } = useTheme();
  const [registrationEnabled, setRegistrationEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchRegisterStatus()
      .then((status) => {
        if (!cancelled) setRegistrationEnabled(status.enabled);
      })
      .catch(() => {
        if (!cancelled) setRegistrationEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // OAuth consent flow passes the target URL via location.state.returnTo
  // (React Router strips unknown query params on navigate()).
  const returnTo = (location.state as { returnTo?: string } | null)?.returnTo;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    
    if (!email || !password) {
      setError(language === "en" ? "Email and password are required" : "E-Mail und Passwort sind erforderlich");
      return;
    }
    
    setIsLoading(true);
    
    try {
      await login(email, password);

      // Only navigate if login was successful
      navigate(returnTo ?? "/", { replace: true });
    } catch (err: unknown) {
      console.error("Login error:", err);
      const errorObj = err as { name?: string; message?: string };
      const isAuthApiError = errorObj?.name === 'AuthApiError';
      const message = isAuthApiError || err instanceof Error ? (err as Error).message : String(err);
      const trimmedMessage = message?.trim() || '';

      if (trimmedMessage.includes('Email not confirmed') || trimmedMessage.includes('E-Mail nicht bestätigt')) {
        setError(language === "en" 
          ? "Please confirm your email address to log in." 
          : "Bitte bestätigen Sie Ihre E-Mail-Adresse, um sich anzumelden.");
      } else if (trimmedMessage.includes('Not permitted') || trimmedMessage.includes('Keine Berechtigung')) {
        setError(language === "en" 
          ? "You don't have permission to access this application" 
          : "Sie haben keine Berechtigung für diese Anwendung");
      } else {
        setError(trimmedMessage || (language === "en" ? "Login failed" : "Anmeldung fehlgeschlagen"));
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="container flex items-center justify-center min-h-screen">
      <div className="w-full max-w-md space-y-8 glass p-8 rounded-xl">
        <div className="space-y-2 text-center">
          <div className="flex justify-center pb-2">
            <Logo variant="login" className="max-w-full" />
          </div>
          <h1 className="text-3xl font-bold">
            {language === "en" ? "Welcome back" : "Willkommen zurück"}
          </h1>
          <p className="text-muted-foreground">
            {language === "en"
              ? "Enter your credentials to continue"
              : "Geben Sie Ihre Anmeldedaten ein"}
          </p>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <label htmlFor="email" className="sr-only">
              {language === "en" ? "Email" : "E-Mail"}
            </label>
            <Input
              id="email"
              type="email"
              placeholder={language === "en" ? "Email" : "E-Mail"}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={isLoading}
              autoComplete="email"
            />
          </div>
          <div className="space-y-2">
            <label htmlFor="password" className="sr-only">
              {language === "en" ? "Password" : "Passwort"}
            </label>
            <Input
              id="password"
              type="password"
              placeholder={language === "en" ? "Password" : "Passwort"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={isLoading}
              autoComplete="current-password"
            />
          </div>
          
          {error && (
            <div className="flex items-center gap-2 p-3 text-sm bg-destructive/10 text-destructive rounded-md">
              <AlertCircle className="h-4 w-4" />
              <p>{error}</p>
            </div>
          )}
          
          <Button type="submit" className="w-full" disabled={isLoading}>
            {isLoading ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                {language === "en" ? "Signing in..." : "Anmelden..."}
              </>
            ) : (
              language === "en" ? "Sign in" : "Anmelden"
            )}
          </Button>
        </form>

        {notice && (
          <div className="flex items-center gap-2 p-3 text-sm bg-amber-500/10 text-amber-600 dark:text-amber-400 rounded-md">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <p>{notice}</p>
          </div>
        )}

        {registrationEnabled && (
          <p className="text-center text-sm text-muted-foreground">
            {language === "en" ? "No account yet? " : "Noch kein Konto? "}
            <Link to="/register" className="underline hover:text-foreground">
              {language === "en" ? "Sign up" : "Registrieren"}
            </Link>
          </p>
        )}
      </div>
    </div>
  );
};

export default Login;
