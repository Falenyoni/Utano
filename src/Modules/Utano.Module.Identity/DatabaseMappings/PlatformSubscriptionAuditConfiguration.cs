using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Utano.Module.Identity.Domain.Entities;

namespace Utano.Module.Identity.DatabaseMappings;

public class PlatformSubscriptionAuditConfiguration : IEntityTypeConfiguration<PlatformSubscriptionAudit>
{
    public void Configure(EntityTypeBuilder<PlatformSubscriptionAudit> builder)
    {
        builder.ToTable("PlatformSubscriptionAudits");
        builder.HasKey(x => x.Id);
        builder.Property(x => x.Actor).HasMaxLength(254).IsRequired();
        builder.Property(x => x.Action).HasMaxLength(32).IsRequired();
        builder.Property(x => x.Reason).HasMaxLength(500).IsRequired();
        builder.Property(x => x.Before).IsRequired();
        builder.Property(x => x.After).IsRequired();
        builder.HasIndex(x => new { x.PracticeId, x.OccurredAt });
    }
}
