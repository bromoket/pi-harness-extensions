// Bun test preload: quota times are shown in the system zone; tests pin one zone so wall-clock and DST
// expectations hold on every machine and CI runner.
process.env.PI_QUOTA_TIMEZONE ??= "Europe/Budapest";
