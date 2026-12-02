import { buildConnectLink } from '#shared/utils/connect'
import { emailTopicsForRole, parseEmailPrefs } from '#shared/utils/email-prefs'
import { mailEnabled } from '../../services/mail'
import { loadAccountUser, loadDriverEquipment } from '../../utils/account'
import { ensurePrimaryCompany, formatInviteCode } from '../../utils/company'
import { loadCompanySettings, serverAddressFor } from '../../utils/settings'
import { requireAuth } from '../../utils/session'

/**
 * Current account fields for Settings.
 *
 * Phone lives only in the user row, not the session cookie, so this is the
 * source of truth after a number change. Drivers also get CDL and truck VIN.
 * `notifications` says which topics this person can also get by email, which are on,
 * and whether the employer has set up email at all. `connection` is what a
 * coworker needs to join: the employer connection link (the QR code holds the
 * same) and the join code they type when creating an account.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const user = await loadAccountUser(auth.userId)
  const driver = await loadDriverEquipment(auth.userId, auth.companyId, auth.driverId)
  const db = useDb()
  const company = await ensurePrimaryCompany(db)
  const settings = await loadCompanySettings(db)
  const server = serverAddressFor(settings, getRequestURL(event).origin)

  return {
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    mobileNumber: user.mobileNumber,
    companyName: auth.companyName,
    driver,
    notifications: {
      emailAvailable: await mailEnabled(db),
      emailTopics: emailTopicsForRole(auth.role),
      emailPrefs: parseEmailPrefs(user.emailPrefs),
    },
    connection: {
      link: buildConnectLink({ server, name: company.name }),
      joinCode: formatInviteCode(company.inviteCode),
    },
  }
})
