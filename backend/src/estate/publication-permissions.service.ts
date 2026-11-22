import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Actor, admin, uuid } from './rules';
@Injectable()
export class PublicationPermissionsService {
  constructor(private db: DataSource) {}
  async available(db: Pick<DataSource, 'query'> = this.db) {
    const [row] = await db.query<{ n: number }[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_user_publication_permissions'",
    );
    return Number(row.n) === 1;
  }
  async allowed(userId: string, tx?: EntityManager) {
    const db = tx || this.db;
    if (!(await this.available(db))) return false;
    const [row] = await db.query<{ direct_publication: number }[]>(
      'SELECT direct_publication FROM estate_user_publication_permissions WHERE user_id=?' +
        (tx ? ' FOR UPDATE' : ''),
      [userId],
    );
    return Number(row?.direct_publication) === 1;
  }
  async set(actor: Actor, id: string, enabled: unknown) {
    admin(actor);
    uuid(id);
    if (typeof enabled !== 'boolean')
      throw new BadRequestException(
        'Indica si autorizas la publicación directa.',
      );
    if (!(await this.available()))
      throw new ServiceUnavailableException(
        'Falta habilitar los permisos de publicación en la base de datos.',
      );
    await this.db.transaction(async (tx) => {
      const [user] = await tx.query<{ id: string }[]>(
        'SELECT id FROM users WHERE id=? FOR UPDATE',
        [id],
      );
      if (!user) throw new NotFoundException('Usuario no encontrado.');
      await tx.query(
        'INSERT INTO estate_user_publication_permissions(user_id,direct_publication,updated_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE direct_publication=VALUES(direct_publication),updated_by=VALUES(updated_by),updated_at=UTC_TIMESTAMP(3)',
        [id, enabled ? 1 : 0, actor.id],
      );
    });
    return { success: true };
  }
}
