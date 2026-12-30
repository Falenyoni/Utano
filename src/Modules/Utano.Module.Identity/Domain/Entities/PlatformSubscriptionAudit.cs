namespace Utano.Module.Identity.Domain.Entities;

// Restricted platform-only history. No patient data or credentials belong here.
public class PlatformSubscriptionAudit
{
    public Guid Id { get; set; }
    public Guid PracticeId { get; set; }
    public string Actor { get; set; } = null!;
    public string Action { get; set; } = null!;
    public string Reason { get; set; } = null!;
    public string Before { get; set; } = null!;
    public string After { get; set; } = null!;
    public DateTimeOffset OccurredAt { get; set; }
}
