import { useEffect, useMemo, useState, useCallback } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AlertCircle, Loader2, Lock, Clock, PieChart as PieChartIcon, Share2, Copy, Check, Link as LinkIcon } from 'lucide-react';
import { toast } from 'sonner';
import NotFound from '@/pages/NotFound';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { useTheme } from '@/contexts/ThemeContext';
import { getPublicFormByShareSlug, submitFormAnswers, uploadFormFile } from '@/services/formService';
import type { FormAnswerValue, FormFieldDefinition, FormUploadedFileValue, PublicFormDefinition } from '@/types/forms';
import { buildInitialAnswers, isDisplayOnlyFormFieldType } from '@/utils/forms';
import { FormFieldsRenderer } from '@/components/forms/FormFieldsRenderer';

const FormSharePage = () => {
  const { tenantName, formShareSlug } = useParams<{ tenantName: string; formShareSlug: string }>();
  const { language } = useTheme();
  const [formDefinition, setFormDefinition] = useState<PublicFormDefinition | null>(null);
  const [answers, setAnswers] = useState<Record<string, FormAnswerValue>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadingFields, setUploadingFields] = useState<Record<string, boolean>>({});
  // Tracks whether the user explicitly picked the "Other..." entry of an option field.
  const [customToggles, setCustomToggles] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [copied, setCopied] = useState(false);
  const submissionId = useMemo(() => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `form-submission-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }, []);

  useEffect(() => {
    if (!tenantName || !formShareSlug) {
      setError('not-found');
      setIsLoading(false);
      return;
    }

    const loadForm = async () => {
      try {
        setIsLoading(true);
        const definition = await getPublicFormByShareSlug(tenantName, formShareSlug);
        setFormDefinition(definition);
        setAnswers(buildInitialAnswers(definition.fields));
        
        // Update document title for the browser tab
        document.title = `${definition.form.name} | ServiceCMS`;

        setError(null);
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load form.');
      } finally {
        setIsLoading(false);
      }
    };

    void loadForm();
  }, [tenantName, formShareSlug, language]);

  // Load MS Teams Share Launcher - wait until form is ready in the DOM
  useEffect(() => {
    if (isLoading || !formDefinition) return;

    const script = document.createElement('script');
    script.src = 'https://teams.microsoft.com/share/launcher.js';
    script.defer = true;
    document.body.appendChild(script);
    
    return () => {
      if (document.body.contains(script)) {
        document.body.removeChild(script);
      }
    };
  }, [isLoading, formDefinition]);

  const requiredFieldNames = useMemo(
    () => new Set(formDefinition?.fields.filter((field) => field.required && !isDisplayOnlyFormFieldType(field.type)).map((field) => field.name) ?? []),
    [formDefinition],
  );

  const handleFileSelect = async (fieldName: string, file: File | null) => {
    if (!file || !tenantName || !formShareSlug) {
      return;
    }

    try {
      setUploadingFields((current) => ({ ...current, [fieldName]: true }));
      const uploaded = await uploadFormFile({ tenantName, identifier: formShareSlug }, {
        file,
        field_name: fieldName,
        submission_id: submissionId,
      }, 'share');

      setAnswers((current) => ({ ...current, [fieldName]: uploaded }));
      toast.success(language === 'en' ? 'File uploaded.' : 'Datei hochgeladen.');
    } catch (uploadError) {
      toast.error(uploadError instanceof Error ? uploadError.message : 'Failed to upload file.');
    } finally {
      setUploadingFields((current) => ({ ...current, [fieldName]: false }));
    }
  };

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-muted/20 px-4">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error === 'Form not found.' || error === 'not-found') {
    return <NotFound />;
  }

  if (error === 'Authentication required.') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-muted/20 px-4">
        <Card className="w-full max-w-lg">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Lock className="h-5 w-5" />
              {language === 'en' ? 'Login required' : 'Anmeldung erforderlich'}
            </CardTitle>
            <CardDescription>
              {language === 'en'
                ? 'This form is only available to authenticated users.'
                : 'Dieses Formular ist nur für angemeldete Nutzer verfügbar.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link to="/login">{language === 'en' ? 'Go to login' : 'Zum Login'}</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!formDefinition) {
    return null;
  }

  const handleSubmit = async () => {
    if (!tenantName || !formShareSlug) return;

    const missingRequiredField = formDefinition.fields.find((field) => {
      if (!requiredFieldNames.has(field.name)) return false;
      if (field.type === 'checkbox') return answers[field.name] !== true;
      if (field.type === 'multi-select') return !Array.isArray(answers[field.name]) || (answers[field.name] as unknown[]).length === 0;
      if (field.type === 'consent-vote' || field.type === 'consent-poll') {
        const val = answers[field.name] as { position?: string; reason?: string } | null;
        if (!val || !val.position) return true;
        if (field.type === 'consent-vote' && (val.position === 'disagree' || val.position === 'block') && !val.reason?.trim()) return true;
        if (field.type === 'consent-poll' && val.position === 'veto' && !val.reason?.trim()) return true;
        return false;
      }
      return answers[field.name] === null || answers[field.name] === '';
    });

    if (missingRequiredField) {
      toast.error(language === 'en'
        ? `Please fill ${missingRequiredField.label}.`
        : `Bitte ${missingRequiredField.label} ausfüllen.`);
      return;
    }

    try {
      setIsSubmitting(true);
      // Drop empty "Other" placeholders (option not typed but toggle left open)
      // from multi-select answers before submitting.
      const cleanedAnswers = Object.fromEntries(
        Object.entries(answers).map(([fieldName, value]) => [
          fieldName,
          Array.isArray(value) ? value.filter((entry) => entry !== '') : value,
        ]),
      );
      await submitFormAnswers({ tenantName, identifier: formShareSlug }, {
        answers: cleanedAnswers,
        source_slug: formDefinition.form.share_slug || formShareSlug,
      }, 'share');
      setSubmitted(true);
      toast.success(language === 'en' ? 'Form submitted.' : 'Formular gesendet.');
    } catch (submitError) {
      toast.error(submitError instanceof Error ? submitError.message : 'Failed to submit form.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopyLink = () => {
    void navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    toast.success(language === 'en' ? 'Link copied to clipboard!' : 'Link in die Zwischenablage kopiert!');
    setTimeout(() => setCopied(false), 2000);
  };

  const isExpired = formDefinition.form.deadline_at && new Date(formDefinition.form.deadline_at) < new Date();
  const isPoll = formDefinition.form.type === 'poll';
  const showResultsLink = isPoll && (formDefinition.form.voting_mode === 'live' || isExpired);

  return (
    <div className="min-h-screen bg-muted/20 px-4 py-10">
      <div className="mx-auto max-w-3xl">
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-4">
              <div>
                <CardTitle>{formDefinition.form.name}</CardTitle>
                {formDefinition.form.description && <CardDescription>{formDefinition.form.description}</CardDescription>}
              </div>
              <div className="flex flex-col items-end gap-2 text-right">
                <div className="flex items-center gap-2">
                  <Button 
                    variant="outline" 
                    size="sm" 
                    className="h-8 gap-2 border-primary/20 bg-primary/5 hover:bg-primary/10"
                    onClick={handleCopyLink}
                  >
                    {copied ? <Check className="h-3.5 w-3.5" /> : <LinkIcon className="h-3.5 w-3.5" />}
                    {language === 'en' ? 'Copy Link' : 'Link kopieren'}
                  </Button>
                  <div 
                    className="teams-share-button" 
                    data-href={window.location.href}
                    data-icon-type="small"
                  />
                </div>
                {isExpired && (
                  <Badge variant="destructive">
                    {language === 'en' ? 'Poll Closed' : 'Umfrage beendet'}
                  </Badge>
                )}
                {showResultsLink && (
                  <Button asChild variant="link" size="sm" className="h-auto p-0">
                    <Link to={`/forms/share/${tenantName}/${formShareSlug}/results`} className="flex items-center gap-1">
                      <PieChartIcon className="h-4 w-4" />
                      {language === 'en' ? 'View Results' : 'Ergebnisse ansehen'}
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-6">
            {submitted ? (
              <div className="space-y-6">
                <Alert>
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>{language === 'en' ? 'Submission received' : 'Antwort erhalten'}</AlertTitle>
                  <AlertDescription>
                    {language === 'en'
                      ? 'Thank you. Your answer has been stored successfully.'
                      : 'Danke. Deine Antwort wurde erfolgreich gespeichert.'}
                  </AlertDescription>
                </Alert>
                {showResultsLink && (
                  <div className="flex justify-center">
                    <Button asChild variant="outline">
                      <Link to={`/forms/share/${tenantName}/${formShareSlug}/results`}>
                        <PieChartIcon className="mr-2 h-4 w-4" />
                        {language === 'en' ? 'Go to Results' : 'Zu den Ergebnissen'}
                      </Link>
                    </Button>
                  </div>
                )}
              </div>
            ) : isExpired ? (
              <Alert variant="destructive">
                <Clock className="h-4 w-4" />
                <AlertTitle>{language === 'en' ? 'Closed' : 'Beendet'}</AlertTitle>
                <AlertDescription>
                  {language === 'en' ? 'This poll is no longer accepting responses.' : 'Diese Umfrage nimmt keine weiteren Antworten mehr an.'}
                </AlertDescription>
              </Alert>
            ) : (
              <div className="space-y-6">
                <FormFieldsRenderer
                  fields={formDefinition.fields}
                  answers={answers}
                  onAnswerChange={(name, value) => setAnswers((current) => ({ ...current, [name]: value }))}
                  customToggles={customToggles}
                  onCustomToggleChange={(name, value) => setCustomToggles((current) => ({ ...current, [name]: value }))}
                  uploadingFields={uploadingFields}
                  onFileSelect={(fieldName, file) => void handleFileSelect(fieldName, file)}
                  disabled={isSubmitting}
                  language={language}
                />

                <Button onClick={() => void handleSubmit()} disabled={isSubmitting} className="w-full">
                  {isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  {language === 'en' ? 'Submit' : 'Absenden'}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default FormSharePage;
