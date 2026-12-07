import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import Logo from "@/components/shared/Logo";
import { useTheme } from "../contexts/ThemeContext";
import { Loader2, AlertCircle, CheckCircle2 } from "lucide-react";
import { fetchRegisterStatus, registerAccount } from "@/services/registrationService";
import Login from "./Login";

/**
 * Public self-service registration (Phase A of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * The API stays the gate: when the flag is off this route renders the login
 * page with a notice — no registration surface leaks beyond what the login
 * page already shows.
 */
const Register = () => {
  const { language } = useTheme();
  const de = language !== "en";

  const [statusLoading, setStatusLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);

  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [requiresEmailConfirmation, setRequiresEmailConfirmation] = useState(true);
  const [completed, setCompleted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchRegisterStatus()
      .then((status) => {
        if (cancelled) return;
        setEnabled(status.enabled);
        setRequiresEmailConfirmation(status.requireEmailConfirmation);
        setStatusLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setEnabled(false);
        setStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    if (!email || !username || !password) {
      setError(de ? "Bitte fülle alle Felder aus." : "Please fill in all fields.");
      return;
    }

    setIsLoading(true);
    try {
      const result = await registerAccount({
        email: email.trim(),
        username: username.trim(),
        password,
      });
      setRequiresEmailConfirmation(result.requiresEmailConfirmation);
      setCompleted(true);
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : de ? "Registrierung fehlgeschlagen" : "Registration failed");
    } finally {
      setIsLoading(false);
    }
  };

  if (statusLoading) {
    return (
      <div className="container flex items-center justify-center min-h-screen">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!enabled) {
    return (
      <Login
        notice={de
          ? "Die Selbst-Registrierung ist derzeit nicht verfügbar."
          : "Self-service registration is currently not available."}
      />
    );
  }

  return (
    <div className="container flex items-center justify-center min-h-screen">
      <div className="w-full max-w-md space-y-8 glass p-8 rounded-xl">
        {completed ? (
          <div className="space-y-4 text-center">
            <div className="flex justify-center pb-2">
              <Logo variant="login" className="max-w-full" />
            </div>
            <CheckCircle2 className="h-10 w-10 mx-auto text-green-500" />
            <h1 className="text-2xl font-bold">
              {de ? "Konto erstellt" : "Account created"}
            </h1>
            <p className="text-muted-foreground">
              {requiresEmailConfirmation
                ? de
                  ? "Bitte bestätige deine E-Mail-Adresse über den Link, den wir dir gesendet haben, bevor du dich anmeldest."
                  : "Please confirm your email address via the link we sent you before signing in."
                : de
                  ? "Du kannst dich jetzt anmelden."
                  : "You can sign in now."}
            </p>
            <Button asChild className="w-full">
              <Link to="/login">{de ? "Zur Anmeldung" : "Go to sign in"}</Link>
            </Button>
          </div>
        ) : (
          <>
            <div className="space-y-2 text-center">
              <div className="flex justify-center pb-2">
                <Logo variant="login" className="max-w-full" />
              </div>
              <h1 className="text-3xl font-bold">
                {de ? "Konto erstellen" : "Create account"}
              </h1>
              <p className="text-muted-foreground">
                {de
                  ? "Erstelle dein kostenloses Konto."
                  : "Create your free account."}
              </p>
            </div>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <label htmlFor="register-email" className="sr-only">
                  {de ? "E-Mail" : "Email"}
                </label>
                <Input
                  id="register-email"
                  type="email"
                  placeholder={de ? "E-Mail" : "Email"}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={isLoading}
                  autoComplete="email"
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="register-username" className="sr-only">
                  {de ? "Benutzername" : "Username"}
                </label>
                <Input
                  id="register-username"
                  type="text"
                  placeholder={de ? "Benutzername" : "Username"}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  disabled={isLoading}
                  autoComplete="username"
                  minLength={3}
                  maxLength={40}
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="register-password" className="sr-only">
                  {de ? "Passwort" : "Password"}
                </label>
                <Input
                  id="register-password"
                  type="password"
                  placeholder={de ? "Passwort (mindestens 8 Zeichen)" : "Password (at least 8 characters)"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={isLoading}
                  autoComplete="new-password"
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
                    {de ? "Konto wird erstellt..." : "Creating account..."}
                  </>
                ) : (
                  de ? "Konto erstellen" : "Create account"
                )}
              </Button>
            </form>
            <p className="text-center text-sm text-muted-foreground">
              {de ? "Bereits ein Konto? " : "Already have an account? "}
              <Link to="/login" className="underline hover:text-foreground">
                {de ? "Anmelden" : "Sign in"}
              </Link>
            </p>
          </>
        )}
      </div>
    </div>
  );
};

export default Register;
