using System.Data;
using System.Net.Mail;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Utano.Module.Core.Modules;
using Utano.Module.Identity.DatabaseMappings;
using Utano.Module.Identity.Domain.Entities;

namespace Utano.Module.Identity.Features.Admin;

// Authentication is performed by ApiKeyMiddleware with the dedicated platform
// credential. Only the trusted server-side portal may assert the operator identity.
[ApiController]
[Route("api/admin/platform")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public class PlatformPracticesEndpoint(
    IdentityDbContext db,
    IEnumerable<IModuleDescriptor> moduleDescriptors) : ControllerBase
{
    [HttpGet("practices")]
    public async Task<IActionResult> List(
        [FromQuery] string? search = null, [FromQuery] int page = 1,
        [FromQuery] int pageSize = 25, CancellationToken ct = default)
    {
        if (page is < 1 or > 10000 || pageSize is < 1 or > 100 ||
            (search?.Length ?? 0) > 200)
            return BadRequest(new { message = "Invalid search or page." });

        var practices = db.Practices.AsNoTracking();
        var now = DateTimeOffset.UtcNow;
        var summary = new
        {
            Total = await practices.CountAsync(ct),
            Professional = await practices.CountAsync(p => p.SubscriptionTier == SubscriptionTier.Professional, ct),
            ActiveTrials = await practices.CountAsync(p => p.IsActive && p.SubscriptionStatus == SubscriptionStatus.Trial &&
                p.TrialEndsAt != null && p.TrialEndsAt > now, ct),
            PendingVerification = await practices.CountAsync(p =>
                !db.Users.Any(u => u.PracticeId == p.Id && u.IsEmailVerified), ct)
        };
        if (!string.IsNullOrWhiteSpace(search))
        {
            var term = search.Trim().ToLowerInvariant();
            practices = practices.Where(p => p.Name.ToLower().Contains(term));
        }
        var total = await practices.CountAsync(ct);
        var items = await practices.OrderBy(p => p.Name).ThenBy(p => p.Id)
            .Skip((page - 1) * pageSize).Take(pageSize)
            .Select(p => new
            {
                p.Id, p.Name, p.IsActive, p.SubscriptionTier, p.SubscriptionStatus,
                p.TrialEndsAt, p.SubscriptionExpiresAt, p.CreatedAt, p.UpdatedAt,
                HasVerifiedAccount = db.Users.Any(u => u.PracticeId == p.Id && u.IsEmailVerified)
            }).ToListAsync(ct);
        return Ok(new { items, total, page, pageSize, summary });
    }

    [HttpGet("practices/{practiceId:guid}/audit")]
    public async Task<IActionResult> Audit(Guid practiceId, CancellationToken ct)
    {
        if (!await db.Practices.AnyAsync(p => p.Id == practiceId, ct))
            return NotFound();
        var items = await db.PlatformSubscriptionAudits.AsNoTracking()
            .Where(a => a.PracticeId == practiceId)
            .OrderByDescending(a => a.OccurredAt).ThenByDescending(a => a.Id)
            .Take(50).ToListAsync(ct);
        return Ok(items);
    }

    [HttpPost("practices/{practiceId:guid}/subscription")]
    public async Task<IActionResult> Change(Guid practiceId, [FromBody] PlatformSubscriptionRequest body, CancellationToken ct)
    {
        if (!Request.Headers.TryGetValue("X-Platform-Actor", out var actorHeader) || actorHeader.Count != 1)
            return Unauthorized();
        var actor = actorHeader.ToString();
        if (actor.Length > 254 || !MailAddress.TryCreate(actor, out var address) || address.Address != actor)
            return Unauthorized();

        var reason = body.Reason?.Trim();
        if (reason is null || reason.Length is < 5 or > 500)
            return BadRequest(new { message = "A reason of 5 to 500 characters is required." });
        if (body.ExpectedUpdatedAt is null)
            return BadRequest(new { message = "Reload the practice before changing its subscription." });

        // Read, validate and write the plan, feature entitlements and audit record in one
        // transaction. A concurrent practice update must not silently overwrite a change.
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var practice = await db.Practices.SingleOrDefaultAsync(p => p.Id == practiceId, ct);
        if (practice is null)
            return NotFound();
        if (practice.UpdatedAt != body.ExpectedUpdatedAt.Value)
            return Conflict(new { message = "The practice changed. Reload before trying again." });

        if (!practice.IsActive || !await db.Users.AnyAsync(u => u.PracticeId == practiceId && u.IsEmailVerified, ct))
            return BadRequest(new { message = "Only active practices with a verified account can change plans." });

        var now = DateTimeOffset.UtcNow;
        var before = Snapshot(practice);
        switch (body.Action)
        {
            case "extend-trial":
                if (body.Days is not (>= 1 and <= 365) ||
                    practice.SubscriptionStatus != SubscriptionStatus.Trial || practice.TrialEndsAt is null)
                    return BadRequest(new { message = "An existing trial and 1 to 365 additional days are required." });
                practice.ExtendTrial(body.Days.Value);
                practice.SetSubscription(SubscriptionTier.Professional, SubscriptionStatus.Trial, null);
                break;
            case "restart-trial":
                if (body.Days is not (>= 1 and <= 365) || practice.TrialEndsAt is null ||
                    practice.TrialEndsAt > now ||
                    !(practice.SubscriptionStatus == SubscriptionStatus.Trial ||
                      (practice.SubscriptionTier == SubscriptionTier.Starter &&
                       practice.SubscriptionStatus == SubscriptionStatus.Active &&
                       practice.SubscriptionExpiresAt is null)))
                    return BadRequest(new { message = "Only a previously started, expired trial can be restarted." });
                practice.StartTrial(body.Days.Value);
                practice.SetSubscription(SubscriptionTier.Professional, SubscriptionStatus.Trial, null);
                break;
            case "set-plan":
                if (body.Tier == SubscriptionTier.Professional)
                {
                    if (body.ExpiresAt is null || body.ExpiresAt <= now)
                        return BadRequest(new { message = "A future Professional subscription expiry is required." });
                    practice.SetSubscription(SubscriptionTier.Professional, SubscriptionStatus.Active, body.ExpiresAt.Value.ToUniversalTime());
                }
                else if (body.Tier == SubscriptionTier.Starter && body.ExpiresAt is null)
                    practice.SetSubscription(SubscriptionTier.Starter, SubscriptionStatus.Active, null);
                else
                    return BadRequest(new { message = "Select Starter or Professional with a valid expiry." });
                break;
            default:
                return BadRequest(new { message = "Unsupported subscription action." });
        }

        // Match the existing Utano plan catalog; never grant user roles or permissions.
        var allowed = moduleDescriptors
            .Where(m => m.Plan == "free" || (practice.SubscriptionTier == SubscriptionTier.Professional && m.Plan == "professional"))
            .Select(m => m.FeatureKey).ToHashSet();
        var known = moduleDescriptors.Select(m => m.FeatureKey).Distinct().ToArray();
        var existing = await db.PracticeFeatures.Where(f => f.PracticeId == practiceId).ToListAsync(ct);
        foreach (var feature in existing)
        {
            if (allowed.Contains(feature.FeatureKey)) feature.Enable();
            else feature.Disable();
        }
        foreach (var key in known.Except(existing.Select(f => f.FeatureKey)))
        {
            var feature = PracticeFeature.Create(practiceId, key);
            if (!allowed.Contains(key)) feature.Disable();
            db.PracticeFeatures.Add(feature);
        }

        db.PlatformSubscriptionAudits.Add(new PlatformSubscriptionAudit
        {
            Id = Guid.NewGuid(), PracticeId = practiceId, Actor = actor, Action = body.Action!,
            Reason = reason, Before = before, After = Snapshot(practice), OccurredAt = now
        });
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return NoContent();
    }

    private static string Snapshot(Practice p) => JsonSerializer.Serialize(new
    {
        tier = p.SubscriptionTier, status = p.SubscriptionStatus,
        trialEndsAt = p.TrialEndsAt, subscriptionExpiresAt = p.SubscriptionExpiresAt
    });
}

public record PlatformSubscriptionRequest(
    string? Action, int? Days, string? Tier, DateTimeOffset? ExpiresAt,
    string? Reason, DateTimeOffset? ExpectedUpdatedAt);
