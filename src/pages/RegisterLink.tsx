import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import Logo from "@/components/shared/Logo";
import { useTheme } from "../contexts/ThemeContext";
import { supabase } from "@/lib/supabase";
import {
  acceptTenantRegistration,
  lookupTenantRegistration,
  uploadRegistrationFile,
  type TenantRegistrationLookup,
} from "@/services/tenantRegistrationService";
import { FormFieldsRenderer } from "@/components/forms/FormFieldsRenderer";
import type { FormAnswerValue, FormFieldDefinition, FormUploadedFileValue } from "@/types/forms";
import { buildInitialAnswers } from "@/utils/forms";

/**
 * Public tenant registration-link acceptance (/register/:token, Chunk 1.5
 * Phase B). Persona handling is server-side: a present session bearer takes
 * the existing-user path (idempotent when already a member); a credentials
 * form takes the new-account path. The structured `account_exists` error
 * code switches the page to the login handoff.
 */
const RegisterLink = () => {
  const { language } = useTheme();
  const de = language !== "en";
  const { token } = useParams<{ token: string }>();
  const registrationToken = token ?? "";

  const [lookupLoading, setLookupLoading] = useState(true);
  const [lookup, setLookup] = useState<TenantRegistrationLookup | null>(null);
  const [lookupError, setLookupError] = useState("");

  const [hasSession, setHasSession] = useState(false);
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [accountExists, setAccountExists] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [completed, setCompleted] = useState<null | { idempotent: boolean }>(null);

  // Custom fields of the link's registration form (registration form per
  // link; system blocks e-mail/username/password are the native inputs).
  const [customAnswers, setCustomAnswers] = useState<Record<string, FormAnswerValue>>({});
  const [customToggles, setCustomToggles] = useState<Record<string, boolean>>({});
  const [uploadingFields, setUploadingFields] = useState<Record<string, boolean>>({});
  const submissionId = useMemo(
    () => (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `reg-${Date.now()}`),
    [],
  );
  const customFields = useMemo(
    () => (lookup?.registration_fields ?? []) as unknown as FormFieldDefinition[],
    [lookup],
  );

  const hasEmptyRequiredCustomField = (): boolean => {
    for (const field of customFields) {
      if (!field.required) continue;
      const value = customAnswers[field.name];
      if (field.type === "checkbox") {
        if (value !== true) return true;
      } else if (field.type === "multi-select") {
        if (!Array.isArray(value) || value.length === 0) return true;
      } else if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
        return true;
      }
    }
    return false;
  };

  const handleFileSelect = async (fieldName: string, file: File | null) => {
    if (!file) return;
    try {
      setUploadingFields((current) => ({ ...current, [fieldName]: true }));
      const uploaded = await uploadRegistrationFile(registrationToken, {
        file,
        field_name: fieldName,
        submission_id: submissionId,
      }) as FormUploadedFileValue;
      setCustomAnswers((current) => ({ ...current, [fieldName]: uploaded }));
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : (de ? "Der Datei-Upload ist fehlgeschlagen." : "File upload failed."));
    } finally {
      setUploadingFields((current) => ({ ...current, [fieldName]: false }));
    }
  };

  useEffect(() => {
    let cancelled = false;
    if (!registrationToken) {
      setLookupError(de ? "Ungültiger Registrierungs-Link." : "Invalid registration link.");
      setLookupLoading(false);
      return;
    }
    lookupTenantRegistration(registrationToken)
      .then((result) => {
        if (cancelled) return;
        setLookup(result);
        setCustomAnswers(buildInitialAnswers(result.registration_fields as unknown as FormFieldDefinition[]));
        setLookupLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLookupError(err instanceof Error && err.message ? err.message : de ? "Ungültiger Registrierungs-Link." : "Invalid registration link.");
        setLookupLoading(false);
      });
    (async () => {
      try {
        const { data } = await supabase.auth.getSession();
        if (!cancelled) setHasSession(!!data.session?.access_token);
      } catch {
        /* session probing is best-effort */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registrationToken]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!email || !username || !password) {
      setError(de ? "Bitte fülle alle Felder aus." : "Please fill in all fields.");
      return;
    }
    if (hasEmptyRequiredCustomField()) {
      setError(de ? "Bitte fülle alle Pflichtfelder aus." : "Please fill in all required fields.");
      return;
    }
    setIsLoading(true);
    try {
      const result = await acceptTenantRegistration(registrationToken, {
        email: email.trim(),
        username: username.trim(),
        password,
      }, customAnswers);
      setCompleted({ idempotent: !!result.idempotent });
    } catch (err) {
      const failure = err as Error & { code?: string };
      if (failure.code === "account_exists") {
        setAccountExists(true);
        setError(de
          ? "Für diese E-Mail-Adresse existiert bereits ein Konto. Melde dich an und öffne den Link erneut, um dem Arbeitsbereich beizutreten."
          : "An account with this e-mail already exists. Sign in and open the link again to join the workspace.");
      } else {
        setError(failure.message || (de ? "Die Anmeldung ist fehlgeschlagen." : "Acceptance failed."));
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleJoinWithSession = async () => {
    setError("");
    if (hasEmptyRequiredCustomField()) {
      setError(de ? "Bitte fülle alle Pflichtfelder aus." : "Please fill in all required fields.");
      return;
    }
    setIsLoading(true);
    try {
      const result = await acceptTenantRegistration(registrationToken, undefined, customAnswers);
      setCompleted({ idempotent: !!result.idempotent });
    } catch (err) {
      const failure = err as Error & { code?: string };
      setError(failure.message || (de ? "Die Anmeldung ist fehlgeschlagen." : "Acceptance failed."));
    } finally {
      setIsLoading(false);
    }
  };

  if (lookupLoading) {
    return (
      <div className="container flex items-center justify-center min-h-screen">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (lookupError || !lookup) {
    return (
      <div className="container flex items-center justify-center min-h-screen">
        <div className="w-full max-w-md space-y-6 glass p-8 rounded-xl text-center">
          <div className="flex justify-center pb-2">
            <Logo variant="login" className="max-w-full" />
          </div>
          <AlertCircle className="h-10 w-10 mx-auto text-destructive" />
          <p className="text-muted-foreground">{lookupError || (de ? "Ungültiger Registrierungs-Link." : "Invalid registration link.")}</p>
          <Button asChild className="w-full">
            <Link to="/login">{de ? "Zur Anmeldung" : "Go to sign in"}</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (!lookup.active) {
    const reasonText = lookup.state_reason === "expired"
      ? (de ? "Dieser Registrierungs-Link ist abgelaufen." : "This registration link has expired.")
      : lookup.state_reason === "exhausted"
        ? (de ? "Dieser Registrierungs-Link ist aufgebraucht." : "This registration link has no uses left.")
        : (de ? "Dieser Registrierungs-Link wurde widerrufen." : "This registration link has been revoked.");
    return (
      <div className="container flex items-center justify-center min-h-screen">
        <div className="w-full max-w-md space-y-6 glass p-8 rounded-xl text-center">
          <div className="flex justify-center pb-2">
            <Logo variant="login" className="max-w-full" />
          </div>
          <AlertCircle className="h-10 w-10 mx-auto text-muted-foreground" />
          <p className="text-muted-foreground">{reasonText}</p>
          <Button asChild className="w-full">
            <Link to="/login">{de ? "Zur Anmeldung" : "Go to sign in"}</Link>
          </Button>
        </div>
      </div>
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
              {de ? "Willkommen im Arbeitsbereich!" : "Welcome to the workspace!"}
            </h1>
            <p className="text-muted-foreground">
              {de
                ? `Du bist jetzt Mitglied von ${lookup.organization_name ?? "dem Arbeitsbereich"}.`
                : `You are now a member of ${lookup.organization_name ?? "the workspace"}.`}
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
              <h1 className="text-2xl font-bold">
                {de ? "Einladung annehmen" : "Accept invitation"}
              </h1>
              <p className="text-muted-foreground">
                {de
                  ? `${lookup.inviter_username ?? lookup.organization_name ?? "Der Arbeitsbereich"} lädt dich ein, beizutreten.`
                  : `${lookup.inviter_username ?? lookup.organization_name ?? "The workspace"} invites you to join.`}
              </p>
              <div className="flex justify-center gap-2 flex-wrap pt-1">
                {lookup.mode === "fixed" ? (
                  <Badge variant="secondary">{de ? "Fester Bereich" : "Fixed area"}</Badge>
                ) : (
                  <Badge variant="secondary">
                    {lookup.organization_name ?? (de ? "Eigener Bereich" : "Own area")}
                  </Badge>
                )}
                {lookup.tenant_roles.map((role) => (
                  <Badge key={role} variant="outline">{role}</Badge>
                ))}
                {lookup.expires_at && (
                  <span className="text-xs text-muted-foreground self-center">
                    {de ? "gültig bis" : "valid until"}{" "}
                    {new Date(lookup.expires_at).toLocaleDateString(de ? "de-DE" : "en-GB")}
                  </span>
                )}
              </div>
            </div>

            {hasSession ? (
              <div className="space-y-4">
                <p className="text-center text-sm text-muted-foreground">
                  {de
                    ? "Du bist in diesem Browser angemeldet. Tritt dem Arbeitsbereich mit deinem bestehenden Konto bei."
                    : "You are signed in in this browser. Join the workspace with your existing account."}
                </p>
                {customFields.length > 0 && (
                  <div className="space-y-4 text-left">
                    <FormFieldsRenderer
                      fields={customFields}
                      answers={customAnswers}
                      onAnswerChange={(name, value) => setCustomAnswers((current) => ({ ...current, [name]: value }))}
                      customToggles={customToggles}
                      onCustomToggleChange={(name, value) => setCustomToggles((current) => ({ ...current, [name]: value }))}
                      uploadingFields={uploadingFields}
                      onFileSelect={(fieldName, file) => void handleFileSelect(fieldName, file)}
                      disabled={isLoading}
                      language={language}
                    />
                  </div>
                )}
                {error && (
                  <div className="flex items-center gap-2 p-3 text-sm bg-destructive/10 text-destructive rounded-md">
                    <AlertCircle className="h-4 w-4" />
                    <p>{error}</p>
                  </div>
                )}
                <Button onClick={() => void handleJoinWithSession()} disabled={isLoading} className="w-full">
                  {isLoading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {de ? "Wird beigetreten..." : "Joining..."}
                    </>
                  ) : (
                    (de ? "Mit diesem Konto beitreten" : "Join with this account")
                  )}
                </Button>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div className="space-y-2">
                  <label htmlFor="register-link-email" className="sr-only">
                    {de ? "E-Mail" : "Email"}
                  </label>
                  <Input
                    id="register-link-email"
                    type="email"
                    placeholder={de ? "E-Mail" : "Email"}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={isLoading}
                    autoComplete="email"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="register-link-username" className="sr-only">
                    {de ? "Benutzername" : "Username"}
                  </label>
                  <Input
                    id="register-link-username"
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
                  <label htmlFor="register-link-password" className="sr-only">
                    {de ? "Passwort" : "Password"}
                  </label>
                  <Input
                    id="register-link-password"
                    type="password"
                    placeholder={de ? "Passwort (mindestens 8 Zeichen)" : "Password (at least 8 characters)"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={isLoading}
                    autoComplete="new-password"
                  />
                </div>

                {customFields.length > 0 && (
                  <div className="space-y-4 border-t pt-4">
                    <FormFieldsRenderer
                      fields={customFields}
                      answers={customAnswers}
                      onAnswerChange={(name, value) => setCustomAnswers((current) => ({ ...current, [name]: value }))}
                      customToggles={customToggles}
                      onCustomToggleChange={(name, value) => setCustomToggles((current) => ({ ...current, [name]: value }))}
                      uploadingFields={uploadingFields}
                      onFileSelect={(fieldName, file) => void handleFileSelect(fieldName, file)}
                      disabled={isLoading}
                      language={language}
                    />
                  </div>
                )}

                {error && (
                  <div className="flex items-start gap-2 p-3 text-sm bg-destructive/10 text-destructive rounded-md">
                    <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                    <p>
                      {error}
                      {accountExists && (
                        <>
                          {" "}
                          <Link to="/login" className="underline font-medium">
                            {de ? "Zur Anmeldung" : "Go to sign in"}
                          </Link>
                        </>
                      )}
                    </p>
                  </div>
                )}

                <Button type="submit" className="w-full" disabled={isLoading}>
                  {isLoading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {de ? "Konto wird erstellt..." : "Creating account..."}
                    </>
                  ) : (
                    (de ? "Konto erstellen und beitreten" : "Create account and join")
                  )}
                </Button>
              </form>
            )}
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

export default RegisterLink;
