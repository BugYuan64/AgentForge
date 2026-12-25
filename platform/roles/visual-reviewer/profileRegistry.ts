import type { PlatformExpertDomain } from "../../contracts/expertSlots.js";
import type { DomainReviewProfile } from "../../contracts/roles.js";

export class VisualReviewProfileRegistry {
  private readonly profiles = new Map<PlatformExpertDomain, DomainReviewProfile>();

  register(profile: DomainReviewProfile, options: { replace?: boolean } = {}): void {
    if (!options.replace && this.profiles.has(profile.domain)) {
      throw new Error(
        `Visual review profile for domain '${profile.domain}' is already registered.`,
      );
    }
    this.profiles.set(profile.domain, profile);
  }

  get(domain: PlatformExpertDomain): DomainReviewProfile | undefined {
    return (
      this.profiles.get(domain) ?? this.list().find((profile) => profile.aliases?.includes(domain))
    );
  }

  has(domain: PlatformExpertDomain): boolean {
    return this.get(domain) !== undefined;
  }

  list(): DomainReviewProfile[] {
    return [...this.profiles.values()];
  }

  reset(): void {
    this.profiles.clear();
  }
}

export const defaultVisualReviewProfileRegistry = new VisualReviewProfileRegistry();
