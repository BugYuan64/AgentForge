import type { PlatformExpertDomain } from "../../contracts/expertSlots.js";
import type { DomainDirectorProfile } from "../../contracts/roles.js";

export class DirectorProfileRegistry {
  private readonly profiles = new Map<PlatformExpertDomain, DomainDirectorProfile>();

  register(profile: DomainDirectorProfile, options: { replace?: boolean } = {}): void {
    if (!options.replace && this.profiles.has(profile.domain)) {
      throw new Error(`Director profile for domain '${profile.domain}' is already registered.`);
    }
    this.profiles.set(profile.domain, profile);
  }

  get(domain: PlatformExpertDomain): DomainDirectorProfile | undefined {
    return (
      this.profiles.get(domain) ?? this.list().find((profile) => profile.aliases?.includes(domain))
    );
  }

  has(domain: PlatformExpertDomain): boolean {
    return this.get(domain) !== undefined;
  }

  list(): DomainDirectorProfile[] {
    return [...this.profiles.values()];
  }

  reset(): void {
    this.profiles.clear();
  }
}

export const defaultDirectorProfileRegistry = new DirectorProfileRegistry();
