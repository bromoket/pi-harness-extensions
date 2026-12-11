/** Time zone for every quota time shown to the user: PI_QUOTA_TIMEZONE, else the system zone, else UTC. */
export function displayZone(env: Record<string, string | undefined> = process.env): string {
    const wanted = env.PI_QUOTA_TIMEZONE?.trim();
    if (wanted) {
        try {
            new Intl.DateTimeFormat("en-GB", { timeZone: wanted });
            return wanted;
        } catch {
            /* An invalid zone falls through to the system zone. */
        }
    }
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
        return "UTC";
    }
}

export const ZONE = displayZone();
