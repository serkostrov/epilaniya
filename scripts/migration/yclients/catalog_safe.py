#!/usr/bin/env python3
"""Select only unambiguous, inactive YCLIENTS catalog rows from a private draft.

No CRM calls. The caller must verify the original CSV checksums before using the
result and keep any emitted packets outside Git.
"""

from collections import defaultdict


def select_catalog(draft):
    offers_by_service = defaultdict(list)
    for offer in draft["offers"]:
        offers_by_service[str(offer["sourceServiceId"])].append(offer)
    services, offers = [], []
    for service in draft["services"]:
        source_id = str(service["sourceServiceId"])
        variants = offers_by_service[source_id]
        if not variants or service["review"] or len(service["nameCandidates"]) != 1 or len(service["categoryCandidates"]) > 1:
            continue
        choices = []
        for offer in variants:
            prices = offer["priceCandidatesMinor"]
            durations = offer["durationCandidatesMinutes"]
            if offer["review"] or len(prices) != 1 or len(durations) != 1:
                break
            price = prices[0]
            if price["from"] is None or price["from"] != price["to"] or price["from"] < 0 or durations[0] <= 0:
                break
            choices.append((price["from"], durations[0]))
        else:
            if len(set(choices)) != 1:
                continue
            price, duration = choices[0]
            services.append({
                "module": "services", "externalId": source_id,
                "data": {"code": f"YC-{source_id}", "name": service["nameCandidates"][0],
                         "category": service["categoryCandidates"][0] if service["categoryCandidates"] else "",
                         "base_price_minor": str(price), "duration_minutes": str(duration),
                         "requires_resource": False, "is_promotion": False,
                         "for_new_clients": False, "active": False},
            })
            for offer, (offer_price, offer_duration) in zip(variants, choices):
                offers.append({"sourceBranchId": str(offer["sourceBranchId"]),
                               "sourceServiceId": source_id,
                               "priceMinor": str(offer_price),
                               "durationMinutes": str(offer_duration)})
    return services, offers
