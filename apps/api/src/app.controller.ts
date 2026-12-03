import { Controller, Get, Header, Optional } from '@nestjs/common';
import { RELEASE_VERSION } from '../../../packages/backend-policy/capabilities.mjs';
import { ReadinessService } from './capabilities/readiness.service.js';
import { FeatureCapabilitiesService } from './capabilities/feature-capabilities.service.js';
import { GeoIndexService } from './live-location/geo-index.service.js';
import { LocationPersistenceService } from './live-location/location-persistence.service.js';
import { OperationalMetricsService } from './observability/operational-metrics.service.js';

@Controller()
export class AppController {
  constructor(private readonly readiness: ReadinessService,
    private readonly features: FeatureCapabilitiesService,
    private readonly metrics: OperationalMetricsService,
    @Optional() private readonly geo?:GeoIndexService,
    @Optional() private readonly locations?:LocationPersistenceService) {}

  @Get('/health')
  health() { return {service:'tamreedy-api', status:'ok', version:process.env.TAMREEDY_RELEASE ?? RELEASE_VERSION}; }

  @Get('/ready')
  ready() { return this.readiness.report(); }

  @Get('/health/ready')
  healthReady() { return this.readiness.report(); }

  @Get('/v1/capabilities')
  capabilities() { return this.features.snapshot(); }

  @Get('/metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metricsEndpoint() {
    const [cache,durable]=await Promise.allSettled([this.geo?.checkpointMetrics(),this.locations?.reconciliationPending()]);
    const probes:Record<string,number>=cache.status==='fulfilled' ? cache.value??{} : {};
    if (durable.status==='fulfilled' && durable.value!==undefined) probes.location_reconciliation_pending=durable.value;
    const lines=Object.entries(probes).flatMap(([name,value])=>[
      `# TYPE tamreedy_${name} ${name.endsWith('_total')?'counter':'gauge'}`,`tamreedy_${name} ${value}\n`,
    ]);
    return this.metrics.render()+lines.join('\n');
  }
}
