export type SupportedLanguage = string;
export const DEFAULT_LANGUAGE: SupportedLanguage = 'ES';

type TranslationMap = Record<string, string>;

export const translations: Record<string, TranslationMap> = {
  ES: {
    'auth.user_not_found': 'No se encontró al usuario',
    'auth.admin_not_found': 'No se encontró al administrador',
    'auth.invalid_credentials': 'Credenciales inválidas',
    'auth.account_disabled': 'La cuenta está desactivada',
    'auth.account_locked': 'La cuenta está bloqueada',
    'auth.account_suspended':
      'Tu cuenta está suspendida. Escríbenos a contacto@ekoru.cl si crees que es un error.',
    'auth.account_pending':
      'Tu cuenta está en revisión. Te avisaremos por correo cuando EKORU la apruebe.',
    'auth.account_rejected':
      'Tu solicitud no fue aprobada. Revisa tu correo para ver el motivo; puedes volver a postular desde "¿Tu negocio no fue aprobado?" en esta página.',
    'auth.panel_not_in_plan':
      'El plan de tu negocio no incluye el panel. Puedes contratar un plan pagado desde tu perfil en EKORU.',
    'auth.panel_no_seat':
      'Tu negocio ya usa todas las cuentas del panel que incluye su plan. Pide al dueño de la cuenta que libere una o que mejore el plan.',
    'auth.login_success': 'Inicio de sesión exitoso',
    'auth.session_closed': 'Sesión cerrada exitosamente',
    'auth.token_refresh_failed': 'No se pudo generar un nuevo token de acceso',
    'auth.token_invalid': 'Token de acceso inválido',
    'auth.token_revoked': 'El token de actualización ha sido revocado',
    'auth.two_factor_code_sent':
      'Te enviamos un código de 6 dígitos a tu correo.',
    'auth.two_factor_confirm_device':
      'Confirma con tu huella o tu rostro, o pide un código por correo.',
    'auth.two_factor_invalid_code': 'El código no es correcto.',
    'auth.two_factor_device_refused':
      'Este teléfono ya no puede confirmar tu inicio de sesión. Pide un código por correo.',
    'auth.two_factor_expired':
      'El código caducó o se intentó demasiadas veces. Inicia sesión de nuevo.',
    'auth.two_factor_resend_wait':
      'Espera {{seconds}} segundos para pedir otro código.',
    'auth.two_factor_send_failed':
      'No pudimos enviar el código. Intenta de nuevo en unos minutos.',
    'auth.two_factor_update_required':
      'Tu cuenta usa verificación en dos pasos. Actualiza la app para iniciar sesión, o entra desde la web.',
    'auth.two_factor_off':
      'Activa la verificación en dos pasos antes de usar tu huella o tu rostro.',
    'errors.unexpected':
      'Ocurrió un error inesperado. Intenta de nuevo en unos minutos. (ref {{ref}})',
  },
  EN: {
    'auth.user_not_found': 'User not found',
    'auth.admin_not_found': 'Admin not found',
    'auth.invalid_credentials': 'Invalid credentials',
    'auth.account_disabled': 'Account is disabled',
    'auth.account_locked': 'Account is locked',
    'auth.account_suspended':
      'Your account is suspended. Write to contacto@ekoru.cl if you think this is a mistake.',
    'auth.account_pending':
      "Your account is under review. We'll email you once EKORU approves it.",
    'auth.account_rejected':
      'Your application was not approved. Check your email for the reason; you can apply again from "Business not approved?" on this page.',
    'auth.panel_not_in_plan':
      "Your business's plan doesn't include the panel. You can get a paid plan from your EKORU profile.",
    'auth.panel_no_seat':
      'Your business already uses every panel account its plan includes. Ask the account owner to free one or upgrade the plan.',
    'auth.login_success': 'Login successful',
    'auth.session_closed': 'Session closed successfully',
    'auth.token_refresh_failed': 'Could not generate a new access token',
    'auth.token_invalid': 'Invalid access token',
    'auth.token_revoked': 'Refresh token has been revoked',
    'auth.two_factor_code_sent': 'We emailed you a 6-digit code.',
    'auth.two_factor_confirm_device':
      'Confirm with your fingerprint or face, or ask for a code by email.',
    'auth.two_factor_invalid_code': "That code isn't right.",
    'auth.two_factor_device_refused':
      "This phone can't confirm your sign-in anymore. Ask for a code by email.",
    'auth.two_factor_expired':
      'The code expired or was tried too many times. Sign in again.',
    'auth.two_factor_resend_wait':
      'Wait {{seconds}} seconds to ask for another code.',
    'auth.two_factor_send_failed':
      "We couldn't send the code. Try again in a few minutes.",
    'auth.two_factor_update_required':
      'Your account uses two-step verification. Update the app to sign in, or sign in on the web.',
    'auth.two_factor_off':
      'Turn on two-step verification before using your fingerprint or face.',
    'errors.unexpected':
      'Something went wrong on our side. Please try again in a few minutes. (ref {{ref}})',
  },
};
