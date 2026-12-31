/**
 * What the adapter of the application takes with a list besides what every list has. It is empty here, and the
 * application says what is in it, after which the compiler knows it wherever a list is asked for:
 *
 *     declare module "juis/data" {
 *         interface ListExtras { path?: string }
 *     }
 */
export interface ListExtras {
}

/** As {@link ListExtras} for a save: what is given to `entity.save({…})` besides what every save has. */
export interface SaveExtras {
}
